#!/usr/bin/env node
// desk MCP server entry point.
//
// Spawned by consumers as a stdio MCP server. Hosts may pass `--root <path>`
// directly, or pass/auto-discover an activation config that carries the root,
// runtime cache, and active worker/overlay identity. Consumers wire this up via
// the sibling `.mcp.claude-codex.json` declaration.
//
//   node ./mcp/index.js --root ~/AgentBundles/slugger.ouro/desk
//
// The same binary serves every consumer (Claude Code worker, Copilot CLI,
// ouroboros daemon per agent). Each consumer supplies or discovers its
// own root/activation context without needing a bespoke Desk CLI.

// Every module imported below must stay loadable on Node releases older than the engines floor (the Node 16 matrix test in __tests__/runtime/never_exit_before_handshake.test.js proves it), because ES module imports load before any code here runs. The version check itself is the first thing main() does.
import { serveFocusHandoff } from "./src/runtime/focus-handoff.js"
import { spawn } from "node:child_process"
import { accessSync, constants, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as path from "node:path"
import {
  resolveStartupActivationConfigPath,
  resolveStartupActivationContext,
  resolveStartupDeskRoot,
  resolveStartupReadinessPolicy,
  resolveStartupRuntimeCacheDir,
  resolveStartupSourceIdentity,
  resolveStartupStateBranch,
} from "./src/runtime/startup-resolve.js"
import {
  findWrongCacheFile,
  importRuntimeServer,
  inspectRuntimeDependencyPack,
} from "./src/runtime/bootstrap.js"
import { startDiagnosticServer } from "./src/runtime/diagnostic-server.js"
import { deskVersion } from "./src/package-metadata.js"
import { createResolveRunner, runInWorker } from "./src/runtime/admission-worker.js"
import { importInChunks } from "./src/runtime/chunked-import.js"
import { watchCopilotSessionRecord } from "./src/runtime/copilot-session.js"
import { createDeskSession, LAUNCHER_READ_ONLY_CODES } from "./src/runtime/desk-session.js"
import lateAnswer from "./src/runtime/late-answer.cjs"
import { startFrontDoor } from "./src/runtime/front-door.js"
import { replaceAfterMs } from "./src/runtime/status-compact.js"
import { withStartupBoot } from "./src/runtime/startup-boot.js"
import { hostedInstructions, isHosted, withHostedStartup } from "./src/runtime/hosted.js"
import { resolveDeskStateDir, resolveReadinessStateHome } from "./src/runtime/last-start.js"
import {
  createRuntimeDiagnostic,
  createSetupDiagnostic,
  createStartupExceptionDiagnostic,
} from "./src/runtime/diagnostics.js"
import {
  discoverNodeCandidates,
  REEXEC_ATTEMPT_ENV,
  reexecWithCompatibleNode,
  selectCompatibleNode,
} from "./src/runtime/node-selection.js"
import { claudeBindingPath, expandHome } from "./src/util/paths.js"
import { applyPublicationMode, publicationArgs } from "./src/runtime/publication-mode.js"
import { createRuntimeRefresher } from "./src/runtime/runtime-swap.js"

export {
  resolveStartupActivationConfigPath,
  resolveStartupActivationContext,
  resolveStartupDeskRoot,
  resolveStartupReadinessPolicy,
  resolveStartupRuntimeCacheDir,
  resolveStartupSourceIdentity,
  resolveStartupStateBranch,
}

// Used only when package.json's engines.node cannot be read as a plain ">=" floor.
const DEFAULT_NODE_FLOOR = [22, 18, 0]
const SHUTDOWN_TIMEOUT_MS = 3000

// The lowest Node that Desk supports, from engines.node in package.json (">=X[.Y[.Z]]").
export function resolveNodeFloor({ mcpRoot, readFile = readFileSync } = {}) {
  try {
    const range = JSON.parse(readFile(path.join(mcpRoot, "package.json"), "utf8")).engines.node
    const match = /^>=\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/u.exec(range.trim())
    if (match !== null) {
      return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)]
    }
  } catch {
    // Fall through to the default floor.
  }
  return DEFAULT_NODE_FLOOR
}

// Compare a Node version ("16.20.2") with a floor using only syntax and APIs every Node release has, because this check runs before Desk trusts the Node it was started on.
export function nodeMeetsFloor(version, floor) {
  const parts = String(version).split(".")
  for (let index = 0; index < 3; index += 1) {
    const part = parseInt(parts[index], 10)
    if (isNaN(part)) return false
    if (part !== floor[index]) return part > floor[index]
  }
  return true
}

export function parseArgs(argv) {
  const args = { root: null, person: null }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root" && argv[i + 1]) {
      args.root = argv[++i]
    } else if (argv[i] === "--host-session-root" && argv[i + 1]) {
      args.hostSessionRoot = argv[++i]
    } else if (argv[i] === "--onboarding" && argv[i + 1]) {
      args.onboarding = argv[++i]
    } else if (argv[i] === "--onboarding-reason" && argv[i + 1]) {
      args.onboardingReason = argv[++i]
    } else if (argv[i] === "--person" && argv[i + 1]) {
      args.person = argv[++i]
    } else if (argv[i] === "--activation-config" && argv[i + 1]) {
      args.activationConfig = argv[++i]
    } else if (argv[i] === "--state-branch" && argv[i + 1]) {
      args.stateBranch = argv[++i]
    } else if (argv[i] === "--degraded" && argv[i + 1]) {
      args.degraded = argv[++i]
    } else if (argv[i] === "--degraded-reason" && argv[i + 1]) {
      args.degradedReason = argv[++i]
    } else if (argv[i] === "--publication" && argv[i + 1]) {
      args.publication = argv[++i]
    }
  }
  return args
}

export function resolveRuntimeInspector({ runtimeImporter, runtimeInspector }) {
  if (runtimeInspector !== undefined) {
    return runtimeInspector
  }
  return runtimeImporter === importRuntimeServer
    ? inspectRuntimeDependencyPack
    : null
}

export function resolveMcpServerVersion({ env = process.env } = {}) {
  return deskVersion(env) ?? "0.0.0"
}

// Desk answers the MCP handshake before it does anything that can fail or take time.
//
// main always receives options (the entrypoint passes onClosed), so there is no default for a missing argument, which would bind to the real stdio and home.
//
// Before the handshake, main does only what must happen in this process before stdio is answered: check the Node version, and move to a compatible Node (re-exec) when no shipped runtime pack fits this one. Everything else (root resolution, activation, the runtime-pack restore, authority, the state branch and the search engine) runs after the handshake as background admission (src/runtime/desk-session.js), which degrades instead of failing and upgrades itself to ready in the same session.
export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
  chdir,
  homeDir,
  mcpRoot = path.dirname(fileURLToPath(import.meta.url)),
  runtimeImporter = importRuntimeServer,
  runtimeInspector,
  diagnosticServerStarter = startDiagnosticServer,
  nodeCandidateDiscoverer = discoverNodeCandidates,
  nodeSelector = selectCompatibleNode,
  nodeReexecutor = reexecWithCompatibleNode,
  readinessPolicy: injectedReadinessPolicy,
  authorityProviders = {},
  nodeVersion = process.versions.node,
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
  stateHome,
  admissionKickoffMs = 1000,
  git,
  watch,
  timers,
  offload = runInWorker,
  newestRelease,
  runtimeRefresher: injectedRefresher,
  crashHandlers = false,
  crashTarget = process,
  parentWatcher = watchParent,
  spawnDetached = spawn,
  handoffChannel = process.channel && typeof process.send === "function" ? process : null,
  onClosed = () => {},
}) {
  // Only a child of the idle proxy takes its launch folder and binding over the handoff. Keep them out of the environment its own children inherit.
  const handoffToken = env.DESK_FOCUS_HANDOFF_TOKEN
  const proxied = handoffChannel && handoffToken && env.DESK_MCP_LAUNCH_CWD
  if (proxied) cwd = env.DESK_MCP_LAUNCH_CWD
  // The proxy says how many stuck servers it has replaced; an older one that cannot replace any says nothing.
  const stalls = proxied && hasText(env.DESK_MCP_STALLS) ? Number(env.DESK_MCP_STALLS) : null
  const owed = stalls !== null && hasText(env.DESK_MCP_OWED) ? JSON.parse(env.DESK_MCP_OWED) : null
  // A newer proxy also answers for a task_update this process is too busy to answer, and says which answers it passed on.
  const answersLate = proxied && env.DESK_MCP_ANSWERS === "1"
  const launch = { cwd, launchBinding: proxied ? env.DESK_MCP_LAUNCH_BINDING : undefined }
  delete env.DESK_MCP_LAUNCH_BINDING
  delete env.DESK_MCP_LAUNCH_CWD
  delete env.DESK_MCP_STALLS
  delete env.DESK_MCP_OWED
  delete env.DESK_MCP_ANSWERS
  delete env.DESK_FOCUS_HANDOFF_TOKEN
  // The tools find the installed plugin (its hooks and the plugins beside it) through DESK_PLUGIN_ROOT. Claude's launcher sets it; Copilot's config passes no environment, and the server's code runs from a source mirror with no `hooks/` beside it, so every host gets this entrypoint's own plugin folder here.
  if (!hasText(env.DESK_PLUGIN_ROOT)) env.DESK_PLUGIN_ROOT = path.resolve(mcpRoot, "..")
  for (const key of ["DESK_PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA"]) {
    if (hasText(env[key]) && !path.isAbsolute(env[key])) env[key] = path.resolve(cwd, env[key])
  }
  runtimeInspector = resolveRuntimeInspector({ runtimeImporter, runtimeInspector })
  const serverVersion = resolveMcpServerVersion({ env })
  const startRuntimeDiagnostic = (options) => diagnosticServerStarter({
    ...options,
    serverVersion,
  })
  // The Node check comes first, before any root, activation or runtime work: on a Node older than the engines floor, Desk goes straight to finding a compatible Node (or to diagnostic mode) and never runs code that may need newer APIs.
  if (!nodeMeetsFloor(nodeVersion, resolveNodeFloor({ mcpRoot }))) {
    return handleUnavailableRuntime({
      argv,
      diagnosticServerStarter: startRuntimeDiagnostic,
      env,
      homeDir,
      inspection: outdatedNodeInspection({ mcpRoot, runtimeInspector }),
      mcpRoot,
      nodeCandidateDiscoverer,
      nodeReexecutor,
      nodeSelector,
      runtimeCacheDir: null,
    })
  }
  const args = parseArgs(argv)
  launch.args = { root: args.root, hostSessionRoot: args.hostSessionRoot, activationConfig: args.activationConfig, stateBranch: args.stateBranch }
  applyPublicationMode(args, env)
  // An overlay that owns root resolution (for example a crew launcher that
  // maps identity to a shared workspace) passes --onboarding when it could not
  // resolve a root. Desk then goes straight to setup mode on that path rather
  // than guessing a home fallback that belongs to a different desk.
  if (hasText(args.onboarding) && !hasText(args.degraded) && !hasText(args.root) && !hasText(args.hostSessionRoot)) {
    return startRuntimeDiagnostic({
      diagnostic: createSetupDiagnostic({
        onboardingSkill: args.onboarding,
        reasonDetail: args.onboardingReason,
        bindingPath: claudeBindingPath(env),
      }),
    })
  }
  // Only a Node that no shipped runtime pack supports is handled before the handshake: the fix (running under a compatible Node) needs stdio this process has not answered yet. The pack's checksum and archive are verified later, during admission.
  const preflight = preflightInspection({ mcpRoot, runtimeInspector })
  if (preflight !== null && !preflight.ok && (preflight.reason === "unsupported_target" || hasText(env[REEXEC_ATTEMPT_ENV]))) {
    return handleUnavailableRuntime({
      argv,
      diagnosticServerStarter: startRuntimeDiagnostic,
      env,
      homeDir,
      inspection: preflight,
      mcpRoot,
      nodeCandidateDiscoverer,
      nodeReexecutor,
      nodeSelector,
      runtimeCacheDir: optional(() => resolveStartupRuntimeCacheDir({ args, cwd, env, homeDir })),
    })
  }

  // Only the stdio entrypoint owns the process. Keep resolving relative paths against the original folder, even if it disappears.
  if (hasText(env.DESK_RUNTIME_CACHE_DIR) && !path.isAbsolute(env.DESK_RUNTIME_CACHE_DIR)) {
    env.DESK_RUNTIME_CACHE_DIR = path.resolve(cwd, expandHome(env.DESK_RUNTIME_CACHE_DIR, env.HOME))
  }
  // Windows paths rooted at a separator still depend on the launch drive.
  chdir?.(path.parse(cwd).root)
  const launcher = launcherMode(args)
  const plainEnv = { ...env }
  const launchPluginVersion = deskVersion({ DESK_PLUGIN_ROOT: path.resolve(mcpRoot, "..") })
  let session = null
  const fallbackWorkerUrls = () => {
    const mirror = session.context.runtime?.source_mirror_path
    return hasText(mirror) ? [pathToFileURL(path.join(mirror, "src", "runtime", "admission-worker.js"))] : []
  }
  // The shipped worker keeps one resolve worker up between jobs; an injected offload (tests) runs every job itself.
  const resolveRunner = offload === runInWorker ? createResolveRunner({ fallbackWorkerUrls }) : { run: offload, close() {} }
  let frontDoor = null
  let handshakeMs = null
  let releaseImport
  // What a later check needs to load a newer runtime the way the first load did; set by the first load.
  const refreshLoad = { options: null, pinned: false }
  const log = (line) => stderr.write(`[desk-mcp] ${line}\n`)
  const tellProxy = (message) => handoffChannel.send({ desk: "focus-handoff", v: 1, token: handoffToken, ...message }, () => {})
  const updates = answersLate ? shareLateSaves(path.join(stateHome ?? resolveDeskStateDir({ env, homeDir }), "late-saves"), { token: handoffToken, tellProxy, log }) : null
  // A long-running server (a host keeps one per project folder for days) loads the newest release again in the background and swaps it in between calls: see runtime-swap.js. Only the shipped importer takes part, and a pinned source is never swapped.
  const runtimeRefresher = injectedRefresher !== undefined ? injectedRefresher
    : runtimeImporter === importRuntimeServer || newestRelease !== undefined
      ? createRuntimeRefresher({ env: plainEnv, log, prepare: ({ running }) => prepareNewerRuntime({ running, refreshLoad }) })
      : null
  session = createDeskSession({
    runtimeRefresher,
    handshakeMs: () => handshakeMs,
    args,
    env,
    authorityProviders,
    deskStateDir: stateHome ?? resolveDeskStateDir({ env, homeDir }),
    readinessStateHome: stateHome === undefined ? resolveReadinessStateHome({ env, homeDir }) : path.join(stateHome, "readiness"),
    git,
    watch,
    timers,
    stderr,
    notifyToolsChanged: () => frontDoor?.notifyToolsChanged(),
    launcher,
    updates,
    replaceStalled: stalls === null ? null : {
      afterMs: replaceAfterMs(stalls),
      owed,
      ask: (owed) => handoffChannel.send({ desk: "focus-handoff", v: 1, token: handoffToken, op: "stalled", owed }, () => {}),
      keep: (until, owed) => handoffChannel.send({ desk: "focus-handoff", v: 1, token: handoffToken, op: "starting", waiting: until > 0, until, owed }, () => {}),
    },
    resumedBinding: launch.launchBinding ? JSON.parse(launch.launchBinding) : null,
    rememberBinding: (binding) => {
      if (binding === launch.launchBinding) return
      launch.launchBinding = binding
      if (proxied) handoffChannel.send({ desk: "focus-handoff", v: 1, token: handoffToken, op: "binding", binding }, () => {})
    },
    // Root and activation resolution read files: they run on the admission worker, never on the thread that answers the host.
    resolveInputs: () => {
      const inputs = resolveRunner.run({
        kind: "resolve",
        input: { args, env: plainEnv, cwd, homeDir, injectedReadinessPolicy, launchBinding: launch.launchBinding },
      })
      if (runtimeImporter !== importRuntimeServer || newestRelease !== undefined || releaseImport !== undefined) return inputs
      // The host can prune this plugin as soon as a missing root is reported. Finish both reads first, but only an unpinned load needs the import result.
      releaseImport = import("./src/runtime/newest-release.js")
      return Promise.allSettled([inputs, releaseImport]).then(() => inputs)
    },
    setupDiagnostic: (error) => createSetupDiagnostic({ pathsTried: error.tried, bindingPath: claudeBindingPath(env) }),
    loadRuntime: async (activation, { onPhase }) => {
      refreshLoad.pinned = activation.sourceIdentity != null || activation.runtimeCacheDir != null
      if (!refreshLoad.pinned && releaseImport) {
        const loading = releaseImport
        releaseImport = undefined
        newestRelease = (await loading).ensureNewestRelease
      }
      const options = { onPhase, activation, env: plainEnv, homeDir, mcpRoot, offload, preflight, runtimeImporter, runtimeInspector, newestRelease, fallbackWorkerUrls, launchPluginVersion }
      refreshLoad.options = options
      return refreshLoad.pinned || newestRelease === undefined ? loadRuntime(options) : loadNewestOrCached(options)
    },
  })
  let kicked = false
  let stopRecordWatch = () => {}
  const kick = () => {
    if (kicked) return
    kicked = true
    session.start()
    // Copilot writes the session record only after starting this server: re-admit as soon as it appears, once the attempt that is running has finished.
    stopRecordWatch = watchCopilotSessionRecord({
      env,
      stateDir: stateHome ?? resolveDeskStateDir({ env, homeDir }),
      onRecord: () => {
        // Neither call rejects: admission turns every failure into a state.
        void session.admission.idle({ waitMs: 60000 }).then(() => session.admission.refresh({ waitMs: 0 }))
      },
    })
  }
  // A hosted Desk (DESK_HOSTED) has no session-start hook: its initialize answer carries the startup instructions, and once the first tools/list is answered it pulls the desk the way session start does.
  const hosted = isHosted(env)
  const hostedRoot = hosted && hasText(args.root) ? path.resolve(cwd, args.root) : null
  // Desk's own session-sync CLI, as a detached child: its git calls block, and they must never block the thread that answers the host.
  // Resolves when the pull ends; a call made while one runs joins it.
  let pulling = null
  const startHostedSync = () => {
    if (hostedRoot === null) return Promise.resolve()
    pulling ??= new Promise((resolve) => pullHosted(resolve)).finally(() => { pulling = null })
    return pulling
  }
  const pullHosted = (done) => {
    const failed = (error) => {
      stderr.write(`[desk-mcp] hosted desk sync failed to start: ${describeError(error)}\n`)
      done()
    }
    try {
      const child = spawnDetached(process.execPath, [path.join(mcpRoot, "scripts", "session-sync.js"), "--root", hostedRoot, ...publicationArgs(env)], {
        cwd: hostedRoot,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: plainEnv,
      })
      child.on("error", failed)
      child.on("exit", done)
      child.unref()
    } catch (error) {
      failed(error)
    }
  }
  const hostedInstructionsText = hosted ? hostedInstructions({ root: hostedRoot, pluginRoot: env.DESK_PLUGIN_ROOT, person: env.DESK_PERSON }) : undefined
  frontDoor = startFrontDoor({
    input,
    output,
    serverVersion,
    instructions: hostedInstructionsText,
    callTool: hosted ? withHostedStartup({ callTool: session.callTool, pull: startHostedSync, instructions: hostedInstructionsText }) : withStartupBoot({ callTool: (call) => session.callTool(call), env, cwd, launch, stateDir: stateHome ?? resolveDeskStateDir({ env, homeDir }), servingRoot: session.servingPluginRoot }),
    onHandshake: () => {
      handshakeMs = Math.round(performance.now())
      kick()
      startHostedSync()
    },
  })
  const stopHandoff = serveFocusHandoff({ channel: handoffChannel, token: handoffToken, session, kick })
  // A client that never sends tools/list still gets admission.
  const kickoff = setTimeout(kick, admissionKickoffMs)
  kickoff.unref?.()
  // Once the server is up, nothing that throws later may end the process: the session records it, degrades and keeps serving.
  const removeCrashHandlers = crashHandlers ? installCrashHandlers({ session, stderr, target: crashTarget, onPeerGone: () => onClosed(0) }) : () => {}
  // A host that is gone leaves nothing to serve: a failed write to it, or a parent that has ended, closes the session instead of keeping it alive with no client.
  const peerGone = (why) => {
    stderr.write(`[desk-mcp] ${why}; closing the session\n`)
    onClosed(0)
  }
  if (crashHandlers) {
    output.on?.("error", (error) => peerGone(`the host's output is gone (${describeError(error)})`))
    parentWatcher({ onGone: () => peerGone("the parent process has ended") })
  }
  // The host's input failing ends the session the same way its ending does: nothing can arrive on it again.
  const closed = frontDoor.closed.catch((error) => stderr.write(`[desk-mcp] the host's input failed (${describeError(error)}); closing the session\n`)).then(async () => {
    clearTimeout(kickoff)
    // A busy server can wake to find its input closed and the proxy's question for its focus both waiting: answer before the listener goes (#4115).
    await new Promise((resolve) => setImmediate(resolve))
    stopHandoff()
    stopRecordWatch()
    let deadline
    let timedOut = false
    try {
      await Promise.race([
        session.dispose(),
        new Promise((resolve) => {
          deadline = setTimeout(() => { timedOut = true; resolve() }, SHUTDOWN_TIMEOUT_MS)
        }),
      ])
    } finally {
      clearTimeout(deadline)
      removeCrashHandlers()
      resolveRunner.close()
    }
    if (timedOut) {
      stderr.write(`[desk-mcp] shutdown timed out after ${SHUTDOWN_TIMEOUT_MS} ms; the session did not finish closing; exiting with failure\n`)
    }
    onClosed(timedOut ? 1 : 0)
  })
  return { frontDoor, session, admission: session.admission, closed }
}

// Tells the proxy where each task_update records that it has begun writing. Null when nothing can be recorded there: this server then keeps its records in memory, and the proxy never says that nothing was written.
function shareLateSaves(dir, { token, tellProxy, log }) {
  try {
    mkdirSync(dir, { recursive: true })
    accessSync(dir, constants.W_OK)
  } catch (error) {
    log(`could not use ${dir}, so what a late task_update saved is remembered only while this server runs: ${error.message}`)
    return null
  }
  tellProxy({ op: "updates", dir })
  return {
    keyFor: (callId) => lateAnswer.updateKey(token, callId),
    report: (key, progress) => tellProxy({ op: "update", key, ...progress }),
  }
}

// A cheap look at the runtime target before the handshake: the support matrix and the pack files, without hashing or unpacking the archive. Null when inspection itself fails (admission reports that later).
function preflightInspection({ mcpRoot, runtimeInspector }) {
  if (runtimeInspector === null) return null
  try {
    return runtimeInspector === inspectRuntimeDependencyPack
      ? inspectRuntimeDependencyPack({ mcpRoot, verifyPack: deferPackVerification })
      : runtimeInspector({ mcpRoot })
  } catch {
    return null
  }
}

function deferPackVerification() {
  return { ok: true, deferred: true, manifest: null, archiveEntries: [] }
}

// Desk's tools run the newest release when the release channel is ahead of the copy that launched this server (src/runtime/newest-release.js): the server loads a copy of the newer `mcp` folder and falls back to this one, and says so, when that cannot finish in its budget or the copy will not load. Only the shipped importer takes part, and a pinned source or runtime cache (an activation config) is never swapped.
async function loadNewestOrCached(options) {
  const { env, homeDir, mcpRoot, newestRelease, launchPluginVersion } = options
  const cached = () => loadRuntime(options)
  const pluginRoot = path.resolve(mcpRoot, "..")
  const release = await newestRelease({ env, pluginRoot, running: deskVersion({ DESK_PLUGIN_ROOT: pluginRoot }), homeDir })
  const withRelease = (loaded, { state, running, latest, reason }) => ({ ...loaded, runtimeStatus: { ...loaded.runtimeStatus, newest_release: { state, plugin_copy: running === null ? launchPluginVersion : running, newest: latest, reason } } })
  if (release.state !== "loaded") return withRelease(await cached(), release)
  options.onPhase("loading_newest_release")
  const newer = await loadRuntime({ ...options, mcpRoot: release.mcpRoot })
  if (newer.runtimeServer !== undefined) return withRelease(newer, release)
  return withRelease(await cached(), { ...release, state: "fell_back", reason: `the ${release.latest} copy did not load` })
}

// A newer runtime, loaded beside the serving one for runtime-swap.js: the newest release's copy, restored and imported as the first load does. `running` is the version serving now. Every outcome other than a loaded runtime leaves the serving one in place and says why.
async function prepareNewerRuntime({ running, refreshLoad }) {
  // The session checks only once a runtime is serving, so the first load has set these.
  const options = refreshLoad.options
  if (refreshLoad.pinned) return { state: "not_applicable", reason: "this session pins its runtime source" }
  const { mcpRoot, homeDir, env, newestRelease, launchPluginVersion } = options
  const pluginRoot = path.resolve(mcpRoot, "..")
  const release = await newestRelease({ env, pluginRoot, running, homeDir })
  if (release.state === "not_applicable") return { state: "not_applicable", reason: release.reason }
  if (release.state === "current") return { state: "current", latest: release.latest }
  if (release.state === "fell_back") return { state: "failed", latest: release.latest, reason: release.reason }
  const newer = await loadRuntime({ ...options, onPhase: () => {}, mcpRoot: release.mcpRoot })
  if (newer.runtimeServer === undefined) return { state: "failed", latest: release.latest, reason: `the ${release.latest} copy did not load (${String(newer.outcome.summary).slice(0, 120)})` }
  const newestStatus = { state: "loaded", plugin_copy: deskVersion({ DESK_PLUGIN_ROOT: pluginRoot }) ?? launchPluginVersion, newest: release.latest }
  return { state: "ready", latest: release.latest, loaded: { ...newer, runtimeStatus: { ...newer.runtimeStatus, newest_release: newestStatus } } }
}

// Inspect, restore and import the runtime from the offline pack. Returns { runtimeServer, runtimeStatus }, or { outcome } naming the degraded state.
// With the shipped importer, the inspection (which hashes and unpacks the archive) and the restore run on the admission worker; only the final import runs here.
async function loadRuntime({ activation, env, mcpRoot, offload, preflight, runtimeImporter, runtimeInspector, onPhase, fallbackWorkerUrls }) {
  const { runtimeCacheDir, sourceIdentity } = activation
  let inspection = null
  let prepared = null
  if (runtimeImporter === importRuntimeServer) {
    let job
    try {
      const workerOptions = offload === runInWorker
        ? { onPhase, fallbackWorkerUrls: [...fallbackWorkerUrls(), pathToFileURL(path.join(mcpRoot, "src", "runtime", "admission-worker.js"))] }
        : { onPhase }
      job = await offload({
        kind: "runtime",
        input: { mcpRoot, env, runtimeCacheDir, sourceIdentity, inspect: runtimeInspector === inspectRuntimeDependencyPack },
      }, workerOptions)
    } catch (error) {
      return restoreFailedOutcome({ inspection, job: { restoreError: error }, mcpRoot, runtimeCacheDir, env })
    }
    if (job.inspectionError) return inspectionFailedOutcome({ mcpRoot, runtimeCacheDir, env })
    inspection = job.inspection ?? null
    if (inspection !== null && !inspection.ok) return runtimeOutcome(runtimeDiagnostic({ inspection, runtimeCacheDir, env }))
    if (job.restoreError) return restoreFailedOutcome({ inspection, job, mcpRoot, runtimeCacheDir, env })
    prepared = job.prepared
  } else if (runtimeInspector !== null) {
    try {
      inspection = preflight === null ? runtimeInspector({ mcpRoot }) : preflight
    } catch {
      return inspectionFailedOutcome({ mcpRoot, runtimeCacheDir, env })
    }
    if (!inspection.ok) {
      return runtimeOutcome(runtimeDiagnostic({ inspection, runtimeCacheDir, env }))
    }
  }
  let runtimeServer
  onPhase("importing_runtime")
  try {
    runtimeServer = prepared === null
      ? await runtimeImporter({ env, mcpRoot, runtimeCacheDir, sourceIdentity })
      : await importPreparedRuntime({ mcpRoot, prepared })
  } catch (error) {
    const wrongCacheFile = prepared === null ? null : findWrongCacheFile(prepared)
    return restoreFailedOutcome({ inspection, job: { restoreError: error }, mcpRoot, runtimeCacheDir, env, wrongCacheFile })
  }
  const importedRuntime = runtimeServer._deskRuntime ?? {
    runtime_cache_dir: runtimeCacheDir,
    source_mirror_path: null,
    target: null,
    loaded_from_source_mirror: false,
  }
  const runtimeStatus = inspection === null
    ? importedRuntime
    : {
        ...inspection.runtime,
        ...importedRuntime,
        state: "ready",
        current_target: inspection.runtime?.current_target ?? inspection.current_target,
        shipped_targets: inspection.runtime?.shipped_targets ?? inspection.shipped_targets ?? [],
        paths_checked: inspection.runtime?.paths_checked ?? inspection.paths_checked ?? [],
        runtime_cache_path: importedRuntime.runtime_cache_dir ?? runtimeCacheDir,
        support_matrix_path: inspection.runtime?.support_matrix_path ?? inspection.support_matrix_path,
      }
  return { runtimeServer, runtimeStatus }
}

// Packages are resolved from inside the mirror, next to its own node_modules, so each one loaded early is the file the server's own import finds. A mirror without the resolver is imported without splitting out its packages.
async function importMirrorInChunks(url) {
  let resolvePackage = null
  try {
    resolvePackage = (await import(new URL("./runtime/resolve-here.js", url).href)).resolvePackage
  } catch {
    // The server's own import reports a missing or broken mirror.
  }
  // The mirror's root, holding its package.json, is our own package: a `#` import resolving inside it is our source, not a package.
  return importInChunks(url, { resolvePackage, ownPackage: new URL("../", url).href })
}

// The last step of the shipped importer, after the worker restored the runtime: load the server from the source mirror, next to its native dependencies.
export async function importPreparedRuntime({ mcpRoot, prepared, load = importMirrorInChunks }) {
  const pluginRoot = path.resolve(mcpRoot, "..")
  const pluginVersion = deskVersion({ DESK_PLUGIN_ROOT: pluginRoot })
  const runtimeServer = await load(pathToFileURL(path.join(prepared.sourceMirrorPath, "src", "server.js")).href)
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

function inspectionFailedOutcome({ mcpRoot, runtimeCacheDir, env }) {
  return runtimeOutcome(runtimeDiagnostic({
    inspection: startupFailureInspection({ mcpRoot, reason: "runtime_inspection_failed" }),
    runtimeCacheDir,
    env,
  }))
}

function restoreFailedOutcome({ inspection, job, mcpRoot, runtimeCacheDir, env, wrongCacheFile = job.restoreError?.wrong_cache_file }) {
  const error = job.restoreError
  return runtimeOutcome(runtimeDiagnostic({
    inspection: inspection ?? startupFailureInspection({ mcpRoot, reason: "runtime_restore_failed" }),
    reason: "runtime_restore_failed",
    runtimeCacheDir,
    env,
    wrongCacheFile,
  }), error)
}

function runtimeOutcome(diagnostic, error) {
  return {
    outcome: {
      state: "degraded",
      code: diagnostic.code,
      summary: diagnostic.summary,
      fix: diagnostic.fix,
      // Errors from the admission worker are plain objects: read their message either way.
      diagnostic: error === undefined ? diagnostic : { ...diagnostic, restore_error: typeof error?.message === "string" ? error.message : String(error) },
    },
  }
}

const LAUNCHER_CODE = /^[a-z][a-z0-9_]{0,63}$/u

// --degraded <code> [--degraded-reason <text>]: a launcher that found a problem it cannot fix still starts Desk connected (refuse-but-connect, ruling 3 of 2026-09-25). Crew-state, repository and identity codes keep reads; every other code, including an unknown one, refuses every data tool. A crew-state code with --state-branch hands the checkout to Desk's own state-branch check, which can recover in the session.
export function launcherMode(args) {
  if (!hasText(args.degraded)) return null
  const code = LAUNCHER_CODE.test(args.degraded) ? args.degraded : "launcher_refused"
  const reason = hasText(args.degradedReason) ? args.degradedReason : `the launcher reported ${code}`
  if (!LAUNCHER_READ_ONLY_CODES.includes(code)) return { code, reason, mode: "refuse", blocksWrites: true }
  const branchChecked = code.startsWith("crew_state_") && hasText(args.stateBranch)
  return { code, reason, mode: "read_only", blocksWrites: !branchChecked }
}

// Last-resort handlers for the process: an exception or rejection nothing caught is recorded by the session (degraded:runtime_exception, then re-admission) instead of ending the process and the host's connection with it. Returns a function that removes them.
export function installCrashHandlers({ session, stderr, target, onPeerGone }) {
  // A write or read on a host connection that is gone can never succeed: ending is the only useful answer, and recording it would degrade and re-admit on every later write.
  const handle = (kind, error) => {
    if (isPeerGoneError(error)) {
      stderr.write(`[desk-mcp] the host connection is gone (${describeError(error)}); closing the session\n`)
      onPeerGone()
      return
    }
    return session.recordException(kind, error)
  }
  const onException = (error) => handle("uncaught_exception", error)
  const onRejection = (reason) => handle("unhandled_rejection", reason)
  target.on("uncaughtException", onException)
  target.on("unhandledRejection", onRejection)
  stderr.write("[desk-mcp] crash handlers installed: an error after the handshake degrades Desk instead of ending it\n")
  return () => {
    target.off("uncaughtException", onException)
    target.off("unhandledRejection", onRejection)
  }
}

const PEER_GONE_CODES = new Set(["EPIPE", "ECONNRESET", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"])

export function isPeerGoneError(error) {
  return error !== null && typeof error === "object" && PEER_GONE_CODES.has(error.code)
}

export const PARENT_CHECK_MS = 5000

// Calls `onGone` once when the process that started this server has ended: its pid changed (a parent that ends leaves the process to init or a subreaper) or it no longer exists. The timer never keeps the process alive. Returns a function that stops it.
export function watchParent({
  onGone,
  initialPpid = process.ppid,
  getPpid = () => process.ppid,
  isAlive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return error?.code === "EPERM"
    }
  },
  intervalMs = PARENT_CHECK_MS,
  setTimer = setInterval,
  clearTimer = clearInterval,
}) {
  if (!(initialPpid > 1)) return () => {}
  const timer = setTimer(() => {
    if (getPpid() !== initialPpid || !isAlive(initialPpid)) {
      clearTimer(timer)
      onGone()
    }
  }, intervalMs)
  timer.unref?.()
  return () => clearTimer(timer)
}

function optional(read) {
  try {
    return read()
  } catch {
    return null
  }
}

// On a Node below the engines floor, inspect only the shipped support matrix so node selection can find a Node that matches one without hashing or unpacking the archive; if inspection is unavailable, selection still runs and falls back to diagnostic mode.
function outdatedNodeInspection({ mcpRoot, runtimeInspector }) {
  const inspection = preflightInspection({ mcpRoot, runtimeInspector })
  return {
    ...(inspection ?? startupFailureInspection({ mcpRoot, reason: "node_below_engines_floor" })),
    ok: false,
    reason: "node_below_engines_floor",
  }
}

async function handleUnavailableRuntime({
  argv,
  diagnosticServerStarter,
  env,
  homeDir,
  inspection,
  mcpRoot,
  nodeCandidateDiscoverer,
  nodeReexecutor,
  nodeSelector,
  runtimeCacheDir,
}) {
  // Only a Node below the engines floor, a target no pack supports, or a re-exec that came back still unsupported reaches this point: each needs a different Node, found before the handshake.
  let selection
  try {
    selection = nodeSelector({
      candidates: nodeCandidateDiscoverer({ env, homeDir }),
      currentTarget: inspection.runtime?.current_target ?? inspection.current_target,
      env,
      nodeFloor: resolveNodeFloor({ mcpRoot }),
      shippedTargets: inspection.runtime?.shipped_targets ?? inspection.shipped_targets ?? [],
    })
  } catch {
    return diagnosticServerStarter({
      diagnostic: runtimeDiagnostic({
        inspection,
        reason: "node_selection_failed",
        runtimeCacheDir,
        env,
      }),
    })
  }
  if (selection.mode === "reexec") {
    try {
      const result = await nodeReexecutor({
        argv,
        entrypointPath: path.join(mcpRoot, "index.js"),
        env,
        executable: selection.executable,
      })
      if (result.forwardedSignal !== null && result.forwardedSignal !== undefined) {
        return result
      }
      if (result.code !== 0 || result.signal !== null) {
        throw new Error(`compatible Node exited with ${result.signal ?? result.code}`)
      }
      return result
    } catch {
      return diagnosticServerStarter({
        diagnostic: runtimeDiagnostic({
          inspection,
          reason: "guarded_reexec_failure",
          pathsChecked: selection.paths_checked,
          runtimeCacheDir,
          env,
        }),
      })
    }
  }
  return diagnosticServerStarter({
    diagnostic: runtimeDiagnostic({
      inspection,
      reason: selection.reason,
      pathsChecked: selection.paths_checked,
      runtimeCacheDir,
      env,
    }),
  })
}

function startupFailureInspection({ mcpRoot, reason }) {
  const currentTarget = {
    id: `${process.platform}-${process.arch}-node-${process.versions.modules}`,
    platform: process.platform,
    arch: process.arch,
    node_abi: process.versions.modules,
  }
  const runtime = {
    current_target: currentTarget,
    shipped_targets: [],
    paths_checked: [mcpRoot],
    support_matrix_path: null,
  }
  return {
    ok: false,
    mode: "diagnostic",
    reason,
    runtime,
  }
}

function runtimeDiagnostic({
  inspection,
  reason = inspection.reason,
  pathsChecked = [],
  runtimeCacheDir,
  env,
  wrongCacheFile,
}) {
  const runtime = inspection.runtime ?? inspection
  return createRuntimeDiagnostic({
    reason,
    failureKind: reason === inspection.reason ? inspection.failure_kind : undefined,
    currentTarget: runtime.current_target,
    shippedTargets: runtime.shipped_targets ?? [],
    pathsChecked: [...(runtime.paths_checked ?? []), ...pathsChecked],
    runtimeCachePath: runtimeCacheDir ?? env.DESK_RUNTIME_CACHE_DIR ?? null,
    supportMatrixPath: runtime.support_matrix_path ?? null,
    wrongCacheFile,
  })
}

function hasText(value) {
  return typeof value === "string" && value.trim().length > 0
}

export function isEntrypoint({
  argv = process.argv,
  moduleUrl = import.meta.url,
  realpath = realpathSync,
} = {}) {
  if (!argv[1]) {
    return false
  }
  const modulePath = fileURLToPath(moduleUrl)
  try {
    return realpath(modulePath) === realpath(argv[1])
  } catch {
    return path.resolve(modulePath) === path.resolve(argv[1])
  }
}

export function runIfEntrypoint({
  argv = process.argv,
  moduleUrl = import.meta.url,
  stderr = process.stderr,
  exit = process.exit,
  launch = main,
  startDiagnostic = startStartupExceptionDiagnostic,
} = {}) {
  if (!isEntrypoint({ argv, moduleUrl })) return null
  // Degrade, never die: anything that throws before the server starts is served as diagnostic mode, so the host's handshake still completes and desk_status names the cause. Only a diagnostic server that cannot run at all (stdio gone) exits.
  const handleStartupException = (err) => {
    stderr.write(`[desk-mcp] startup exception: ${describeError(err)}; serving diagnostic mode\n`)
    return Promise.resolve()
      .then(() => startDiagnostic({ error: err }))
      .catch((diagnosticError) => {
        stderr.write(`[desk-mcp] fatal: ${describeError(diagnosticError)}\n`)
        exit(1)
      })
  }
  try {
    // The host closing stdin ends the session: exit rather than linger on background admission or a watcher.
    return Promise.resolve(launch({ onClosed: (code = 0) => exit(code), crashHandlers: true, chdir: process.chdir })).catch(handleStartupException)
  } catch (err) {
    return handleStartupException(err)
  }
}

// Serve the startup-exception diagnostic on stdio (tests pass their own streams).
export function startStartupExceptionDiagnostic({
  error,
  input,
  output,
}) {
  return startDiagnosticServer({
    diagnostic: createStartupExceptionDiagnostic({ error }),
    serverVersion: resolveMcpServerVersion(),
    input,
    output,
  })
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

// Only launch the server when run as the entry point, not when imported
// (tests import `parseArgs` without spawning a stdio server).
runIfEntrypoint()

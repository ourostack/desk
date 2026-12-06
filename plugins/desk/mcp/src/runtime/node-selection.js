import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process"
import { readdirSync, statSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { isUniversalRuntimeTarget } from "./runtime-deps.js"

const DEFAULT_NODE_FLOOR = [22, 18, 0]

function versionMeetsFloor(versionText, floor) {
  if (typeof versionText !== "string") return false
  const parts = versionText.replace(/^v/u, "").split(".")
  for (let index = 0; index < 3; index += 1) {
    const part = Number.parseInt(parts[index], 10)
    if (Number.isNaN(part)) return false
    if (part !== floor[index]) return part > floor[index]
  }
  return true
}

export const REEXEC_ATTEMPT_ENV = "DESK_MCP_REEXEC_ATTEMPT"

const probeScript = [
  "process.stdout.write(JSON.stringify({",
  "platform: process.platform,",
  "arch: process.arch,",
  "node_abi: process.versions.modules,",
  "node_version: process.version,",
  "}))",
].join("")

export function discoverNodeCandidates({
  currentExecutable = process.execPath,
  env = process.env,
  homeDir = env.HOME ?? os.homedir(),
  platform = process.platform,
  readDirectory = readdirSync,
} = {}) {
  const executableName = platform === "win32" ? "node.exe" : "node"
  const candidates = []
  addExecutable(candidates, currentExecutable)
  for (const directory of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    addExecutable(candidates, path.join(directory, executableName))
  }
  const nvmVersionsRoot = path.join(homeDir, ".nvm", "versions", "node")
  if (isDirectory(nvmVersionsRoot)) {
    for (const version of readDirectorySafely(nvmVersionsRoot, readDirectory).sort()) {
      addExecutable(candidates, path.join(nvmVersionsRoot, version, "bin", executableName))
    }
  }
  for (const candidate of [
    path.join(homeDir, ".volta", "bin", executableName),
    path.join(homeDir, ".asdf", "shims", executableName),
    path.join(homeDir, ".local", "share", "mise", "shims", executableName),
  ]) {
    addExecutable(candidates, candidate)
  }
  return candidates
}

export function probeNodeRuntime({
  executable,
  env = process.env,
  spawnSync = nodeSpawnSync,
} = {}) {
  const result = spawnSync(executable, [
    "--input-type=module",
    "--eval",
    probeScript,
  ], { windowsHide: true,
    encoding: "utf8",
    env,
    shell: false,
    timeout: 2000,
  })
  if (result.error !== undefined || result.status !== 0) {
    return {
      ok: false,
      executable,
      reason: result.error?.code ?? "probe_failed",
    }
  }
  try {
    const runtime = JSON.parse(result.stdout.trim())
    if (
      typeof runtime.platform !== "string" ||
      typeof runtime.arch !== "string" ||
      typeof runtime.node_abi !== "string"
    ) {
      throw Object.assign(new Error("Use a Node that answers the version probe: invalid probe response"), { code: "node_selection_use_a_node_that_answers" })
    }
    return {
      ok: true,
      executable,
      ...runtime,
    }
  } catch {
    return {
      ok: false,
      executable,
      reason: "invalid_probe_response",
    }
  }
}

export function selectCompatibleNode({
  candidates = [],
  currentTarget,
  env = process.env,
  nodeFloor = DEFAULT_NODE_FLOOR,
  probe = (executable) => probeNodeRuntime({ executable, env }),
  shippedTargets = [],
} = {}) {
  if (hasText(env[REEXEC_ATTEMPT_ENV])) {
    return {
      mode: "diagnostic",
      reason: "guarded_reexec_failure",
      paths_checked: [],
    }
  }
  const pathsChecked = []
  for (const executable of candidates) {
    pathsChecked.push(executable)
    const runtime = probe(executable)
    if (!runtime?.ok) {
      continue
    }
    const target = shippedTargets.find((candidate) => (
      candidate !== null &&
      typeof candidate === "object" &&
      (
        (
          candidate.platform === runtime.platform &&
          candidate.arch === runtime.arch &&
          String(candidate.node_abi) === String(runtime.node_abi)
        ) || (
          isUniversalRuntimeTarget(candidate) &&
          versionMeetsFloor(runtime.node_version, nodeFloor)
        )
      )
    ))
    if (target !== undefined && target.id !== currentTarget?.id) {
      return {
        mode: "reexec",
        executable,
        target,
        paths_checked: pathsChecked,
      }
    }
  }
  return {
    mode: "diagnostic",
    reason: "no_compatible_node",
    paths_checked: pathsChecked,
  }
}

export function reexecWithCompatibleNode({
  argv = process.argv.slice(2),
  entrypointPath,
  env = process.env,
  executable,
  parentProcess = process,
  raiseSignal = (signal) => parentProcess.kill(parentProcess.pid, signal),
  spawn = nodeSpawn,
} = {}) {
  return new Promise((resolve, reject) => {
    let childClosed = false
    let forwardedSignal = null
    const child = spawn(executable, [entrypointPath, ...argv], { windowsHide: true,
      env: {
        ...env,
        [REEXEC_ATTEMPT_ENV]: "1",
      },
      shell: false,
      stdio: "inherit",
    })
    const forwardSignal = (signal) => {
      if (childClosed || forwardedSignal !== null) {
        return
      }
      forwardedSignal = signal
      child.kill(signal)
    }
    // cleanup() removes this listener when the child closes, so it only ever runs while the child is alive.
    const terminateChildOnParentExit = () => {
      child.kill("SIGTERM")
    }
    const signalHandlers = new Map(
      ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => [
        signal,
        () => forwardSignal(signal),
      ]),
    )
    const cleanup = () => {
      for (const [signal, handler] of signalHandlers) {
        parentProcess.removeListener(signal, handler)
      }
      parentProcess.removeListener("exit", terminateChildOnParentExit)
    }
    for (const [signal, handler] of signalHandlers) {
      parentProcess.on(signal, handler)
    }
    parentProcess.once("exit", terminateChildOnParentExit)
    child.once("error", (error) => {
      childClosed = true
      cleanup()
      reject(error)
    })
    child.once("close", (code, signal) => {
      childClosed = true
      cleanup()
      resolve({ code, signal, forwardedSignal })
      if (forwardedSignal !== null) {
        queueMicrotask(() => raiseSignal(forwardedSignal))
      }
    })
  })
}

function addExecutable(candidates, candidate) {
  if (!hasText(candidate) || candidates.includes(candidate) || !isFile(candidate)) {
    return
  }
  candidates.push(candidate)
}

// An unreadable path (for example one under a directory the user cannot search) is not a candidate.
function isFile(candidate) {
  try {
    return statSync(candidate, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

// An unreadable path (for example one under a directory the user cannot search) is not a candidate.
function isDirectory(candidate) {
  try {
    return statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true
  } catch {
    return false
  }
}

function readDirectorySafely(candidate, readDirectory) {
  try {
    return readDirectory(candidate)
  } catch {
    return []
  }
}

function hasText(value) {
  return typeof value === "string" && value.trim().length > 0
}

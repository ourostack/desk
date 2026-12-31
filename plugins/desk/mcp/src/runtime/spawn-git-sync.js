// Git that can wait on a server, for callers that need its answer before they go on. `spawnSync`'s own limit stops Git alone and
// leaves the connection's process running (#4496), and nothing can run here while it blocks. So a Node process of its own runs
// Git through `spawnGitAsync`, which ends everything Git started, and passes its answer back.

import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

// As first loaded, so a `spawnSync` patched since is known for a stand-in.
const REAL_SPAWN_SYNC = spawnSync
const CHILD = fileURLToPath(new URL("./spawn-git-child.js", import.meta.url))
// What the child gets on top of Git's own limit: to start on a busy machine, and to stop Git.
const CHILD_ALLOWANCE_MS = 15_000
const NETWORK_COMMANDS = new Set(["clone", "fetch", "ls-remote", "pull", "push"])

/** Whether Git talks to a remote for this argument list, which may open with `-c`, `-C` and `--git-dir` pairs. */
export function reachesRemote(args) {
  let at = 0
  while (["-c", "-C", "--git-dir"].includes(args[at])) at += 2
  return NETWORK_COMMANDS.has(args[at]) && args[at + 1] !== "--get-url"
}

/** `spawnSync` with text output, for a command that can wait on a server: at its `timeout` everything it started is stopped. */
export function spawnGitSync(command, args, { cwd, env = process.env, timeout }, { child = CHILD, allowanceMs = CHILD_ALLOWANCE_MS } = {}) {
  const ran = spawnSync(process.execPath, [child], {
    cwd,
    input: JSON.stringify({ command, args, env, timeout }),
    encoding: "utf8",
    timeout: timeout + allowanceMs,
    maxBuffer: Infinity,
    windowsHide: true,
  })
  let answer
  try {
    answer = JSON.parse(ran.stdout)
  } catch {
    // Git may have done its work, so this is no exit code of Git's.
    return { status: null, signal: ran.signal, stdout: "", stderr: ran.stderr ?? "", error: ran.error ?? Object.assign(new Error("Run it again: Git's answer was lost"), { code: "spawn_git_sync_answer_lost" }) }
  }
  const { error, ...result } = answer
  return error === undefined ? result : { ...result, error: Object.assign(new Error(error.message), { code: error.code }) }
}

/** `spawnGit`, with commands that reach a remote stopped whole at their limit. A stand-in for `spawnSync` is used as it is. */
export function stoppable(spawnGit) {
  return (command, args, options) => (spawnGit === REAL_SPAWN_SYNC && command === "git" && reachesRemote(args) ? spawnGitSync : spawnGit)(command, args, options)
}

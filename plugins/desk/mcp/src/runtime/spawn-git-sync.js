// Git that can wait on a server, for callers that need its answer before they go on. `spawnSync`'s own limit stops Git alone and
// leaves the connection's process running (#4496). Git leads a process group here, so what it left can be ended once
// `spawnSync` returns. Windows has no process groups, and once Git is gone nothing links the connection to it: there a Node
// process of its own runs Git through `spawnGitAsync`, which ends the whole tree, and passes its answer back.

import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

// As first loaded, so a `spawnSync` patched since is known for a stand-in.
const REAL_SPAWN_SYNC = spawnSync
const CHILD = fileURLToPath(new URL("./spawn-git-child.js", import.meta.url))
// What the child gets on top of Git's own limit: to start on a busy machine, and to stop Git.
const CHILD_ALLOWANCE_MS = 15_000
// What Git started gets this long to remove its lock files.
const STOP_GRACE_MS = 2_000
const STOP_CHECK_MS = 20
const NETWORK_COMMANDS = new Set(["clone", "fetch", "ls-remote", "pull", "push"])

// Becomes the command, after leaving a watcher in its group. Ctrl-C reaches this process and no longer Git, and a limit kept
// here ends with this process, so the watcher ends the group when this process is gone. A SIGCONT, which nothing
// else minds, says the answer is in. One sent before the `trap` is missed, so once the command has ended the limit counts too.
const LEAD_GROUP = `left=$1; shift
command -v "$1" >/dev/null || exit 127
(
  trap exit CONT
  while kill -0 $PPID; do
    kill -0 $$ || { [ $left -gt 0 ] && left=$((left - 1)); } || exit
    sleep 1 || exit
  done
  trap "" TERM
  kill -TERM -$$
  sleep 2
  kill -KILL -$$
) </dev/null >/dev/null 2>&1 &
exec "$@"`

/** Whether Git talks to a remote for this argument list, which may open with `-c`, `-C` and `--git-dir` pairs. */
export function reachesRemote(args) {
  let at = 0
  while (["-c", "-C", "--git-dir"].includes(args[at])) at += 2
  return NETWORK_COMMANDS.has(args[at]) && args[at + 1] !== "--get-url"
}

/** End what is left of the process group `leader` led. Blocks until it is gone, or for the grace. */
function endGroup(leader) {
  const pause = new Int32Array(new SharedArrayBuffer(4))
  try {
    process.kill(-leader, "SIGTERM")
    for (let waited = 0; waited < STOP_GRACE_MS; waited += STOP_CHECK_MS) {
      Atomics.wait(pause, 0, 0, STOP_CHECK_MS)
      process.kill(-leader, 0)
    }
    process.kill(-leader, "SIGKILL")
  } catch {
    // Everything in the group has ended.
  }
}

function dismissWatcher(leader) {
  try {
    process.kill(-leader, "SIGCONT")
  } catch {
    // It has left already.
  }
}

/** `spawnSync` with text output, for a command that can wait on a server: at its `timeout` everything it started is stopped. */
export function spawnGitSync(command, args, options, { platform = process.platform, ...helper } = {}) {
  if (platform === "win32") return answerFromChild(command, args, options, helper)
  // Node passes `detached` on for `spawnSync` too, though its documentation names it only for `spawn`.
  const lead = { encoding: "utf8", ...options, detached: true }
  const ran = spawnSync("/bin/sh", ["-c", LEAD_GROUP, "sh", String(Math.ceil((options.timeout ?? 0) / 1000)), command, ...args], { ...lead, windowsHide: true })
  // The shell found no such command: let Node say so in its own words.
  if (ran.status === 127 && ran.stderr === "") return spawnSync(command, args, { ...lead, windowsHide: true })
  // Git can also end by itself while its connection holds on until the limit: then there is an exit code and an error.
  // Without a pid nothing started, and 0 would name this process's own group.
  if (ran.pid > 0) {
    if (ran.status === null || ran.error) endGroup(ran.pid)
    else dismissWatcher(ran.pid)
  }
  if (ran.error) ran.error.message = ran.error.message.replace("/bin/sh", command)
  return ran
}

function answerFromChild(command, args, { cwd, env = process.env, timeout }, { child = CHILD, allowanceMs = CHILD_ALLOWANCE_MS }) {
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

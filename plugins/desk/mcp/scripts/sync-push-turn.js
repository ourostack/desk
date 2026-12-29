#!/usr/bin/env node
// A push worker that waits for its turn on Windows: it loads the worker (sync-push.js, about 120 MB) only once the worker
// before it has ended, and then becomes it. Elsewhere a small shell does this. See src/runtime/push-turn.js.
// Arguments: seconds to sleep, the process to wait for (0 for none), the longest wait for one that waits for checks, the
// longest wait ever, the status file, then the worker script and its arguments.
import { pathToFileURL } from "node:url"
import { waitForTurn } from "../src/runtime/push-turn.js"

const [debounce, before, turn, longest, statusFile, script, ...args] = process.argv.slice(2)
await waitForTurn({ debounceS: Number(debounce), before: Number(before), turnS: Number(turn), longestS: Number(longest), statusFile })
process.argv = [process.execPath, script, ...args]
try {
  await import(pathToFileURL(script))
} catch (error) {
  const code = "worker_not_loaded"
  console.error(`${code}: the push did not start, so the save is only on this machine (${error.message}). Run ${script} --root <desk> to push it.`)
  // The code a shell gives for a command it could not start. The server that saved records it as a push that did not start.
  process.exitCode = 127
}

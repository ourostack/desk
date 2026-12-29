#!/usr/bin/env node
// The detached push worker: schedulePush (runtime/sync-worker.js) launches this script detached, off the
// calling MCP tool's own short-lived process, so a debounced push survives that process exiting before
// the debounce window elapses (ruling 1, spec.md §2 "Background push, one retry") -- see
// `runSyncPushCli`/`runPushWorker` in src/runtime/sync-worker.js for the CLI surface and the
// retry logic, and their own tests. Delivery restores the shipped parser on demand when running from
// the installed plugin without a neighboring node_modules.
import { fileURLToPath } from "node:url"
import { leaveToTurn } from "../src/runtime/push-order.js"

// One started straight in the background has not taken its turn yet. It leaves that to a small shell and ends before it loads the worker.
if (!leaveToTurn({ argv: process.argv.slice(2), env: process.env, script: fileURLToPath(import.meta.url) })) {
  const { runSyncPushCli } = await import("../src/runtime/sync-worker.js")
  // runPushWorker and its own writers already degrade internally rather than throw (including a state-guard
  // refusal under an inherited NODE_TEST_CONTEXT), and runSyncPushCli prints any failure as one line and returns its
  // exit code, so a detached worker never ends in an uncaught rejection.
  process.exitCode = await runSyncPushCli()
}

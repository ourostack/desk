import { spawnSync } from "node:child_process"
import { runLaunch as launch } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"

// Given `spawnSync` itself, a launch runs each Git command that reaches a remote in a Node process of its own, which is slow under coverage. A stand-in runs Git directly; `spawn_git_sync.test.js` covers that process.
export const runLaunch = (options = {}) => launch({ spawnSyncImpl: (...args) => spawnSync(...args), ...options })

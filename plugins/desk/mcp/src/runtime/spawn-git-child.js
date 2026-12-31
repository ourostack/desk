// The process `spawnGitSync` waits for: one Git command from stdin, its answer as JSON on stdout.
import { readFileSync } from "node:fs"
import { spawnGitAsync } from "./spawn-git-async.js"

const { command, args, env, timeout } = JSON.parse(readFileSync(0, "utf8"))
const { error, ...result } = await spawnGitAsync(command, args, { env, timeout, windowsHide: true })
process.stdout.write(JSON.stringify({ ...result, ...(error ? { error: { code: error.code, message: error.message } } : {}) }))

// The process `spawnGitSync` waits for: one Git command from stdin, its answer as JSON on stdout.
import { text } from "node:stream/consumers"
import { spawnGitAsync } from "./spawn-git-async.js"

const { command, args, env, timeout } = JSON.parse(await text(process.stdin))
const { error, ...result } = await spawnGitAsync(command, args, { env, timeout, windowsHide: true })
process.stdout.write(JSON.stringify({ ...result, ...(error ? { error: { code: error.code, message: error.message } } : {}) }))

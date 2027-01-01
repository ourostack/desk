import { spawnSync } from "node:child_process"
import { fastGitAnswer } from "../../../../../plugins/desk/mcp/src/runtime/fast-refs.js"

// What Desk gets from Git outside a test: its own answer from the `.git` files where it has one, otherwise a process.
// A test that steps in on some calls passes the others here, so each costs what it costs a person (a process takes far longer on Windows).
export function realGit(command, args, options) {
  const fast = command === "git" && args[0] === "-C" && options?.encoding === "utf8" ? fastGitAnswer(args[1], args.slice(2), options.input, options.env) : null
  return fast ?? spawnSync(command, args, options)
}

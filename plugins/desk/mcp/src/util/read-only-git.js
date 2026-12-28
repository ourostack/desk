// Git's `status` and `diff` also save refreshed file times, and take `.git/index.lock` to do it. Killed at that moment they leave an empty lock that
// stops every save (#4101), so a read of Desk's never takes it.

/**
 * `env` for a Git call that only reads. `GIT_OPTIONAL_LOCKS=0` covers `status`. `diff` ignores it and needs `diff.autoRefreshIndex=false`,
 * with which `diff --name-only` also lists files whose time alone changed: use `changedNames` for names.
 */
export function readOnlyEnv(env = process.env) {
  const at = Number.parseInt(env.GIT_CONFIG_COUNT, 10) || 0
  return { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: String(at + 1), [`GIT_CONFIG_KEY_${at}`]: "diff.autoRefreshIndex", [`GIT_CONFIG_VALUE_${at}`]: "false" }
}

const NUMSTAT = /^(?:\d+|-)\t(?:\d+|-)\t/u

/** Runs `git diff --name-only …` on the working tree through `call(args, env)` without the index lock, and returns its answer. `--numstat` compares contents, so a new time alone is no change. */
export function changedNames(args, call) {
  const nul = args.includes("-z")
  const answer = call(args.flatMap((arg) => (arg === "--name-only" ? ["--numstat", "--no-renames"] : [arg])), readOnlyEnv())
  const end = nul ? "\0" : "\n"
  return typeof answer.stdout === "string" ? { ...answer, stdout: answer.stdout.split(end).map((row) => row.replace(NUMSTAT, "")).join(end) } : answer
}

/** True for `git diff --name-only …` on the working tree. */
export const readsWorktreeNames = (args) => args[0] === "diff" && args[1] === "--name-only"

// Git's `status` and `diff` also save refreshed file times, and take `.git/index.lock` to do it. Killed at that moment they leave an empty lock that
// stops every save (#4101), so a read of Desk's never takes it.

/**
 * `env` for a Git call that only reads. `GIT_OPTIONAL_LOCKS=0` covers `status`. `diff` ignores it and needs `diff.autoRefreshIndex=false`,
 * with which most of its forms also report files whose time alone changed: ask `changedNames` or `unchanged` about the working tree instead.
 */
export function readOnlyEnv(env = process.env) {
  const at = Number.parseInt(env.GIT_CONFIG_COUNT, 10) || 0
  return { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: String(at + 1), [`GIT_CONFIG_KEY_${at}`]: "diff.autoRefreshIndex", [`GIT_CONFIG_VALUE_${at}`]: "false" }
}

/**
 * Answers `git diff --name-only …` on the working tree through `call(args, env)`, without the index lock. It asks `git status`, the one read that
 * compares contents, binary files' too, without saving what it learned. Names aren't quoted. With `HEAD`, a staged change counts as well, even one
 * the file on disk has since undone.
 */
export function changedNames(args, call) {
  const at = args.includes("--") ? args.indexOf("--") : args.length
  const options = args.slice(2, at)
  const passed = options.filter((arg) => !["-z", "--relative", "--no-relative", "HEAD"].includes(arg))
  const answer = call(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=no", ...passed, ...args.slice(at)], readOnlyEnv())
  if (typeof answer.stdout !== "string") return answer
  // A row is `XY name`, and Y is blank when the file on disk is what the index holds.
  let names = answer.stdout.split("\0").filter((row) => row !== "" && (row[1] !== " " || options.includes("HEAD"))).map((row) => row.slice(3))
  if (names.length > 0 && options.includes("--relative")) {
    const folder = call(["rev-parse", "--show-prefix"], process.env)
    if (folder.status !== 0) return folder
    const { length } = String(folder.stdout).replace(/\r?\n$/u, "")
    names = names.map((name) => name.slice(length))
  }
  const end = options.includes("-z") ? "\0" : "\n"
  return { ...answer, stdout: names.map((name) => name + end).join("") }
}

/** True when no tracked file on disk differs from the index, submodules included. False when Git can't say. */
export function unchanged(call) {
  const answer = changedNames(["diff", "--name-only", "-z", "--ignore-submodules=none", "--"], call)
  return answer.status === 0 && !answer.error && !answer.signal && answer.stdout === ""
}

/** True for `git diff --name-only …` on the working tree. */
export const readsWorktreeNames = (args) => args[0] === "diff" && args[1] === "--name-only"

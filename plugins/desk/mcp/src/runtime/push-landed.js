// A push cut off at its limit may have reached the server first, so only the server can say whether it landed.

/** Whether `ref` at `remote` is `commit`: "landed", "absent", or "unknown" when the server doesn't say. `git` answers `{ status, stdout }`. */
export function pushLanded(git, remote, ref, commit) {
  const seen = git(["ls-remote", "--refs", remote, ref])
  if (seen.status !== 0) return "unknown"
  return String(seen.stdout).split(/\r?\n/u).includes(`${commit}\t${ref}`) ? "landed" : "absent"
}

/** What to say of a push that was cut off and isn't known to have landed. */
export const cutOffPush = (landed) => `the push was cut off at its time limit, and ${landed === "absent" ? "the server did not have it when asked" : "the server could not be asked whether it arrived"}`

// A push cut off at its limit may have reached the server first, so only the server can say whether it landed.

/** Whether `ref` at `remote` holds `commit`, which others may have built on since: "landed", "absent", or "unknown" when that can't be told. `git` answers `{ status, stdout }`. */
export function pushLanded(git, remote, ref, commit) {
  const seen = git(["ls-remote", "--refs", remote, ref])
  if (seen.status !== 0 || seen.error || seen.signal) return "unknown"
  const tip = String(seen.stdout).split(/\r?\n/u).find((line) => line.endsWith(`\t${ref}`))?.split("\t")[0]
  if (tip === undefined) return "absent"
  if (tip === commit) return "landed"
  const fetched = git(["fetch", "--quiet", "--no-tags", remote, ref])
  if (fetched.status !== 0 || fetched.error || fetched.signal) return "unknown"
  const ancestor = git(["merge-base", "--is-ancestor", commit, tip])
  return ancestor.error || ancestor.signal ? "unknown" : { 0: "landed", 1: "absent" }[ancestor.status] ?? "unknown"
}

/** What to say of a push that did not finish and isn't known to have landed. */
export const cutOffPush = (landed) => `the push did not finish, and ${landed === "absent" ? "the server did not have it when asked" : "the server could not be asked whether it arrived"}`

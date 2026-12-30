"use strict";

// The hosted eval workflow (.github/workflows/isolated-skill-evals.yml) checks out the "wording under test" at a ref the
// operator names at dispatch. `actions/checkout` resolves a full 40-char commit SHA or a branch/tag name, but NOT an
// abbreviated ("short") SHA — a `git checkout <short>` in a freshly fetched checkout fails because the object was never
// fetched (ourostack/desk#3460, run 51983002544). This module turns a short SHA into its full SHA before the checkout, so a
// short SHA works like the input's own description promises, and leaves a full SHA or a branch/tag name untouched.

// A commit SHA is lowercase hex. A full one is exactly 40 characters; GitHub accepts an abbreviation of at least 4, but the
// workflow only needs to expand the ones `checkout` would reject, so treat 7..39 hex as a short SHA to resolve and 40 as full.
// Anything else (a branch, a tag, a partial of fewer than 7 that would be ambiguous anyway) is a name passed through as-is.
function refKind(ref) {
  if (typeof ref !== "string" || ref === "") return "empty";
  if (/^[0-9a-f]{40}$/u.test(ref)) return "full";
  if (/^[0-9a-f]{7,39}$/u.test(ref)) return "short";
  return "name";
}

// resolve(short) returns the full 40-char SHA for a short SHA (it is only ever called for a "short" ref). It throws if the
// short SHA names no commit; resolveRef surfaces that as a clear "could not resolve" error so the dispatch reds early with a
// message instead of failing deep inside `actions/checkout`.
function resolveRef(ref, resolve) {
  switch (refKind(ref)) {
    case "empty":
      throw new Error("a ref is required: a full commit SHA, a short SHA, or a branch or tag name");
    case "full":
    case "name":
      return ref;
    default: {
      let full;
      try {
        full = resolve(ref);
      } catch (error) {
        throw new Error(`could not resolve the short commit ${ref} to a full SHA (${error.message}); pass a full 40-character SHA or a branch name`);
      }
      full = typeof full === "string" ? full.trim() : "";
      if (!/^[0-9a-f]{40}$/u.test(full)) throw new Error(`could not resolve the short commit ${ref} to a full SHA; pass a full 40-character SHA or a branch name`);
      return full;
    }
  }
}

// The resolve() resolveRef calls on the CLI path: expand a short SHA with the GitHub API through `gh`, which the hosted
// runner has signed in; the repository comes from env.GITHUB_REPOSITORY. execFileSync is passed in so tests drive it without
// spawning `gh`.
function ghResolve(short, env, execFileSync) {
  const repository = env.GITHUB_REPOSITORY;
  if (!repository) throw new Error("GITHUB_REPOSITORY is not set");
  return execFileSync("gh", ["api", `repos/${repository}/commits/${short}`, "--jq", ".sha"], { encoding: "utf8" });
}

// The runner a hosted run may use besides main's own (ourostack/desk#4431): the full SHA of a commit already on main. The runner is
// started beside the Copilot login, so a branch name, or a commit that never merged, is refused. standing(full) says where the commit
// is compared with main, in the words of GitHub's compare API: "behind" is part of main's history, "identical" is its newest commit.
function runnerOnMain(ref, resolve, standing) {
  if (!["short", "full"].includes(refKind(ref))) throw new Error("a runner commit has to be a full or short commit SHA, not a branch or tag name");
  const full = resolveRef(ref, resolve);
  let status;
  try {
    status = standing(full).trim();
  } catch (error) {
    throw new Error(`could not check that ${full} is on main (${error.message})`);
  }
  if (status !== "behind" && status !== "identical") throw new Error(`${full} is not on main (compared with main it is "${status}")`);
  return full;
}

// Compares with the commit of main this run was started from. The hosted jobs run from main only, so GITHUB_SHA is on it.
function ghStanding(full, env, execFileSync) {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA: main } = env;
  if (!repository || !main) throw new Error("GITHUB_REPOSITORY and GITHUB_SHA have to be set");
  return execFileSync("gh", ["api", `repos/${repository}/compare/${main}...${full}?per_page=1`, "--jq", ".status"], { encoding: "utf8" });
}

// `node scripts/eval-ref.cjs <ref>` prints the ref to check out (a short SHA expanded, anything else unchanged) and nothing
// else, so the workflow can do `full=$(node scripts/eval-ref.cjs "$REF")`. `--on-main <commit>` prints a runner's full SHA the
// same way. Returns the exit code: 0 with the ref on `out`, or 1 with the error on `err`.
function cli(argv, out, err, resolve, standing) {
  try {
    out(argv[2] === "--on-main" ? runnerOnMain(argv[3], resolve, standing) : resolveRef(argv[2], resolve));
    return 0;
  } catch (error) {
    err(`${error.message}\n`);
    return 1;
  }
}

module.exports = { refKind, resolveRef, ghResolve, runnerOnMain, ghStanding, cli };

/* istanbul ignore next -- dispatch only; cli(), ghResolve() and ghStanding() are unit-tested directly */
if (require.main === module) {
  const { execFileSync } = require("node:child_process");
  process.exitCode = cli(
    process.argv,
    (text) => process.stdout.write(text),
    (text) => process.stderr.write(text),
    (short) => ghResolve(short, process.env, execFileSync),
    (full) => ghStanding(full, process.env, execFileSync),
  );
}

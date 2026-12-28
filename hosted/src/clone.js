// The gateway's clone of the desk repository, which every Desk child works
// in. Git authenticates to GitHub only through the credential helper, which
// asks the gateway's token socket; no token is written to the clone.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HELPER_PATH = fileURLToPath(new URL("../bin/git-credential-desk.js", import.meta.url));
const shellQuote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
export const CREDENTIAL_HELPER = `!node ${shellQuote(HELPER_PATH)}`;

// Runs git and resolves with its stdout, or rejects with its stderr.
// `timeoutMs` ends a Git that has stopped getting anywhere.
export function runGit(args, { cwd, env = process.env, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env, encoding: "utf8", timeout: timeoutMs }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git ${args.filter((a) => !a.startsWith("credential.")).join(" ")} failed: ${stderr.trim() || error.message}`));
      else resolve(stdout);
    });
  });
}

// Points GitHub credentials at the helper only. The empty value first clears
// any helper inherited from system or global config.
async function configure(dir, git) {
  const helperKey = "credential.https://github.com.helper";
  await git(["-C", dir, "config", "--replace-all", helperKey, ""]);
  await git(["-C", dir, "config", "--add", helperKey, CREDENTIAL_HELPER]);
  await git(["-C", dir, "config", "credential.useHttpPath", "false"]);
  await git(["-C", dir, "config", "pull.rebase", "true"]);
  // Without this, every Git command first looks on disk for each file CHECKED_OUT leaves out, tens of thousands of them on an old desk. In
  // return, whoever writes one of those files tells Git (Desk's desk_save).
  await git(["-C", dir, "config", "sparse.expectFilesOutsideOfPatterns", "true"]);
}

// What the clone checks out: the desk's Markdown (cards, logs, lessons) and its settings, which is all Desk's tools read. Evidence files, most of
// a desk and growing every day, stay in Git: Desk's moves and staging keep them (`--sparse`), and its hosted instructions tell the agent they
// aren't on disk here (runtime/hosted.js). The last pattern that matches a path decides.
export const CHECKED_OUT = ["/*", "!*.*", "*.md", "**/_meta/**", "/_shared/**/*.json", "/pages/**/*.json", "/.*", "/.*/**"];

// Several times what cloning takes. Every session waits on one clone, so a stalled one must end for another to start.
const STALLED_MS = 60_000;

// Git lists every file it wants in one request, and splits that request once it outgrows this buffer (1 MB by default). GitHub answered split
// ones with "HTTP 400" and "not our ref", which failed starts. This holds over a million files.
const POST_BUFFER = "http.postBuffer=67108864";

// Clones https://github.com/<repo>.git into `dir` when `dir` is absent or
// empty. The clone is partial (no blobs until Git needs them), which keeps the
// first start short; Desk's push, with its replay onto origin, works the same
// on it, and Git fetches any missing blob through the credential helper.
// It checks out CHECKED_OUT. An existing clone is not re-cloned
// (Desk's own boot syncs it); its credential settings and its sparse patterns
// are written again, so they follow this gateway's install and CHECKED_OUT.
export async function ensureClone({ dir, repo, git = runGit }) {
  const present = existsSync(dir) && readdirSync(dir).length > 0;
  if (present && !existsSync(join(dir, ".git"))) {
    throw new Error(`${dir} holds files but is not a Git checkout; refusing to clone over it.`);
  }
  if (!present) {
    await git(["-c", "credential.helper=", "-c", `credential.helper=${CREDENTIAL_HELPER}`, "clone", "--quiet", "--no-checkout", "--filter=blob:none", `https://github.com/${repo}.git`, dir], { timeoutMs: STALLED_MS });
  }
  // On an existing clone this also removes left-out files that are unchanged on disk.
  try {
    await configure(dir, git);
    await git(["-C", dir, "sparse-checkout", "set", "--no-cone", ...CHECKED_OUT]);
    if (!present && (await hasCommit(dir, git))) await git(["-c", POST_BUFFER, "-C", dir, "checkout", "--quiet", (await git(["-C", dir, "symbolic-ref", "--short", "HEAD"])).trim()], { timeoutMs: STALLED_MS });
  } catch (error) {
    // A fresh clone that never checked out would look present next start, with every file staged as deleted: empty the directory (it may be a
    // volume mount, so it stays) so the next start clones again.
    if (!present) for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true });
    throw error;
  }
}

// False for a repository with no commits yet, which has nothing to check out: its clone has no remote branches. A failed read rejects, so the
// clone is emptied rather than left unchecked-out.
const hasCommit = async (dir, git) => (await git(["-C", dir, "for-each-ref", "--count=1", "refs/remotes/origin/"])).trim() !== "";

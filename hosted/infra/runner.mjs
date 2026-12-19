// The command runner provision-identity.mjs and identity-checks.mjs share. Every call to az or gh goes through it,
// so tests replace it with a recording fake.
import { spawn } from "node:child_process";

// Runs a command and resolves with { stdout }. stdin carries `input` (a secret, at times); a failure names the
// command's first three words and az's first error line, never the arguments or the input.
//
// The command's stdin is a real pipe, through `cat`: Node gives a child a Unix socket, and on Linux opening
// /dev/stdin on a socket fails. az then quietly sends `--body @/dev/stdin` as that literal text, which Graph refuses
// with 400 (#2922: the workflow's Apple renewal), and `--file /dev/stdin` can't be read. The command and its
// arguments reach sh as positional parameters, never as script text, so nothing in them is interpreted.
export const PIPE_STDIN = 'cat | "$0" "$@"';
export function defaultRunner(cmd, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", PIPE_STDIN, cmd, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolve({ stdout });
      const error = new Error(`${[cmd, ...args.slice(0, 3)].join(" ")} failed: ${stderr.trim().split("\n")[0] || `exit ${code}`}`);
      error.stderr = stderr;
      reject(error);
    });
    // A command that never reads stdin may exit first; that is not a failure of the write.
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

export const trimOneNewline = (text) => (text.endsWith("\n") ? text.slice(0, -1) : text);

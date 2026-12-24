import { execFile } from "node:child_process"

/**
 * The tracked files at or under `rel` in `dir` that a sparse checkout leaves off this disk, relative to `dir`: a hosted desk keeps only what Desk
 * reads, but the desk still has them. `git ls-files -t` marks them `S`. Empty on a full checkout, outside Git, or when Git fails.
 */
export function leftOutFiles(dir, rel = ".") {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, "ls-files", "-t", "-z", "--", rel], { windowsHide: true, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? [] : stdout.split("\0").filter((line) => line.startsWith("S ")).map((line) => line.slice(2)))
    })
  })
}

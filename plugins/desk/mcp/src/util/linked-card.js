import { lstatSync, promises as fs } from "node:fs"
import { isPathContained } from "./paths.js"
import { readCardTextForUpdate } from "./fm.js"
import { gitRepositoryState, indexEntries, literalPath } from "./git-stage.js"
import { git } from "./cas-commit.js"
import * as path from "node:path"

// Git records the link, not its text. Admit only a clean tracked target, including
// checking the bytes Git may overlook through assume-unchanged or skip-worktree.
export async function cleanLinkedCard({ file, root, spawnGit, refuse }) {
  if (!lstatSync(file).isSymbolicLink()) return null
  const repository = gitRepositoryState(root, spawnGit)
  if (repository.state === "not_git") return null
  if (repository.state !== "git") throw refuse({ reason: "Git could not identify the desk's repository" })
  const target = await fs.realpath(file), realRoot = await fs.realpath(root)
  const rel = path.relative(realRoot, target).split(path.sep).join("/")
  if (!isPathContained(realRoot, target) || literalPath(rel) !== rel || !(await fs.stat(target)).isFile()) {
    throw refuse({ reason: "the target is not a regular file inside this desk" })
  }
  const status = git(spawnGit, realRoot, ["--literal-pathspecs", "status", "--porcelain=v1", "--untracked-files=all", "--", rel])
  if (!status.ok) throw refuse({ reason: "Git could not read the target's changes" })
  if (status.stdout !== "") throw refuse({ reason: "the target has uncommitted work" })
  const entries = indexEntries(realRoot, [rel], spawnGit)
  if (entries?.length !== 1 || entries[0].stage !== "0" || !/^100(?:644|755)$/u.test(entries[0].mode)) {
    throw refuse({ reason: "the target is not a clean tracked file" })
  }
  const text = await readCardTextForUpdate(file)
  const holds = (how) => {
    const blob = git(spawnGit, realRoot, ["hash-object", how, "--stdin"], { input: text })
    return blob.ok && blob.stdout.trim() === entries[0].sha
  }
  const asIs = !holds(`--path=${rel}`)
  if (asIs && !holds("--no-filters")) throw refuse({ reason: "the target's text differs from its tracked version" })
  return { root: realRoot, target, rel, text, asIs, entry: entries[0] }
}

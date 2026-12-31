import { promises as fs } from "node:fs"
import * as path from "node:path"
import { commit, git, mkShared, write } from "./_sync_delivery.js"

const CAUGHT_UP = "desk: catch up with delivered commits"
export const noChangeTimes = process.platform === "win32" ? "Windows keeps no change time for a file" : false
export const read = (root, name) => fs.readFile(path.join(root, name), "utf8")
export const status = root => git(root, ["status", "--porcelain", "--untracked-files=all"]).split("\n").filter(Boolean).sort()
export const publish = root => git(root, ["push", "-q", "origin", "main"])
// Git keeps the time of a move in whole seconds.
export const nextSecond = () => new Promise(resolve => setTimeout(resolve, 1_100))

export async function behind({ extra = [] } = {}) {
  const { desk, elsewhere } = await mkShared()
  for (const name of ["changed.md", "removed.md", "untouched.md", "edited.md", "mine.md"]) await commit(elsewhere, name, `${name} one\n`, `add ${name}`)
  publish(elsewhere)
  git(desk, ["pull", "-q", "--ff-only"])
  await nextSecond()
  for (const name of ["changed.md", "untouched.md", "edited.md"]) await write(elsewhere, name, `${name} two\n`)
  for (const name of ["added.md", ...extra]) await write(elsewhere, name, "added\n")
  await fs.unlink(path.join(elsewhere, "removed.md"))
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "two"])
  publish(elsewhere)
  git(desk, ["fetch", "-q"])
  return { desk, elsewhere }
}

export const loseIndex = desk => git(desk, ["update-ref", "--no-deref", "-m", CAUGHT_UP, "refs/heads/main", "origin/main", "HEAD"])

// What the reported desk held: the branch moved, the files were written, and neither the index nor any record of the move was left.
export async function lostIndex({ written = ["changed.md", "added.md", "edited.md"], removed = true, extra } = {}) {
  const { desk, elsewhere } = await behind({ extra })
  loseIndex(desk)
  for (const name of written) await write(desk, name, git(desk, ["show", `HEAD:${name}`]))
  if (removed) await fs.unlink(path.join(desk, "removed.md"))
  return { desk, elsewhere }
}

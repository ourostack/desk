import { promises as fs } from "node:fs"
import * as path from "node:path"
import { cleanLinkedCard } from "../util/linked-card.js"
import { git, treeLines } from "../util/cas-commit.js"
import { commitIndexPaths, entryLines, headOf, indexEntries, repositoryPrefix, stagePaths } from "../util/git-stage.js"
import { defaultBranchForPublication, publishCardCommit } from "../util/main-publish.js"
import { assertCleanContentTarget } from "../desk/content-home.js"
import { stageLocked } from "./archive-state.js"
import { commitFailure, withNext } from "../util/route-around.js"
import { worktreePublication } from "../runtime/worktree-publication.js"

export async function prepareLinkedUpdate({ file, deskRoot, trackFile, admission, spawnGit, previous = null }) {
  const refuse = (reason) => Object.assign(new Error(`task_update: Read the linked card with \`git status\` and \`git diff\`, then commit or finish its existing work, or replace its link with a real file and retry. Desk cannot safely commit this linked target: ${reason}. Nothing was written.`), { code: "task_update_linked_card_not_clean_or_tracked" })
  const linked = await cleanLinkedCard({ file, root: deskRoot, spawnGit, refuse })
  if (linked === null) {
    if (previous !== null) throw refuse("the card's link changed during this call")
    return null
  }
  const { root, target, rel, entry } = linked
  assertCleanContentTarget(deskRoot, rel, admission, "task_update")
  for (const companion of [trackFile, path.join(path.dirname(file), "log.md")]) {
    try {
      if (await fs.realpath(companion) === target) throw refuse("the target is also a track table or task log")
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  const head = headOf(root, spawnGit), branch = git(spawnGit, root, ["symbolic-ref", "--short", "-q", "HEAD"])
  const prefix = repositoryPrefix(root, spawnGit)
  if (!head || !branch.ok || !branch.stdout.trim() || prefix === null ||
      JSON.stringify(treeLines(spawnGit, root, head, [rel])) !== JSON.stringify(entryLines([entry]))) {
    throw refuse("Git could not confirm a branch and committed target matching its index")
  }
  const prepared = { ...linked, head, branch: branch.stdout.trim(), prefix }
  if (previous !== null && ["target", "text", "head", "branch", "prefix"].some(key => prepared[key] !== previous[key])) {
    throw refuse("the linked card or checkout changed during this call")
  }
  return prepared
}

export async function commitLinkedUpdate({ linked, text, companions, message, card, deskRoot, spawnGit }) {
  const { root, rel, entry, head, branch, prefix } = linked
  const paths = [rel, ...companions]
  const failed = (reason) => ({ commit: withNext({
    status: "failed", reason: `The linked target was written but not committed: ${reason}`,
    route_around: {
      summary: "The linked target's update is on disk, but nothing was committed. Read the target and staged changes, leave other writers' work alone, and report the failure. The person who owns those changes can reconcile them before retrying task_update.",
      held: true,
      steps: [
        { step: "Read the target and companion files' Git status; it changes nothing.", argv: ["git", "-C", root, "status", "--short", "--", ...paths] },
        { step: "Compare their staged and unstaged text; these commands change nothing.", argv: [["git", "-C", root, "diff", "--", ...paths], ["git", "-C", root, "diff", "--cached", "--", ...paths]] },
      ],
    },
  }) })
  worktreePublication()?.beforeStage(paths.map(file => path.resolve(root, file)))
  const staged = companions.length === 0 ? { ok: true } : stagePaths(root, companions, spawnGit)
  if (!staged.ok) return failed(staged.stderr)
  const others = companions.length === 0 ? [] : indexEntries(root, companions, spawnGit)
  if (others === null) return failed("Git could not read the companion files")
  const blob = git(spawnGit, root, ["hash-object", "-w", ...(linked.asIs ? ["--no-filters"] : [`--path=${rel}`]), "--stdin"], { input: text })
  if (!blob.ok) return failed(blob.stderr)
  const wanted = { ...entry, sha: blob.stdout.trim() }
  const before = new Map([[rel, entry]]), expected = new Map([[rel, wanted]])
  const update = (env) => spawnGit("git", ["-C", root, "update-index", "-z", "--index-info"], {
    windowsHide: true, encoding: "utf8", timeout: 10_000, env, input: `${wanted.mode} ${wanted.sha}\t${prefix}${rel}\0`,
  })
  const recheck = () => {
    const now = git(spawnGit, root, ["symbolic-ref", "--short", "-q", "HEAD"])
    if (!now.ok || now.stdout.trim() !== branch) throw new Error("the checkout changed branch")
  }
  let result
  try {
    result = await stageLocked({ root, scope: [rel], spawnGit }, before, expected, update, true, recheck)
  } catch (error) {
    return failed(`Git could not stage the captured target: ${error.message}`)
  }
  if (result === null) return failed("another writer staged a different version of the target; leave that staged work alone")
  if (result.status !== 0 || result.error || result.signal) return failed(result.stderr || "Git could not stage the captured target")
  const entries = [wanted, ...others]
  const defaultBranch = defaultBranchForPublication(root, spawnGit)
  const committed = defaultBranch === null
    ? commitIndexPaths(root, paths, entries, message, spawnGit, branch, { head })
    : publishCardCommit({ root, relPaths: paths, message, defaultBranch, spawnGit, cardBase: head,
      capturedEntries: entries.map(item => ({ ...item, path: `${prefix}${item.path}` })),
      expectedEntries: entryLines(entries.map(item => ({ ...item, path: `${prefix}${item.path}` }))) })
  return committed.ok ? { published: committed.published === true, ref: committed.commit ?? "HEAD" }
    : { commit: commitFailure({ root, paths, message, committed, card, deskRoot }) }
}

import { promises as fs } from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { clearAbandonedLock } from "../factory/process-lock.js"
import { foldPath, nativeGitPath, samePath } from "./native-path.js"
import { readProcessStart } from "../readiness/process-start.js"
import { EXACT, sameFile } from "../util/file-identity.js"

// Both names are locked: a branch can be reacquired at a different path, and a
// worktree path can be reused with another branch. Locks outlive worktree admin.
// Paths from Git arrive with forward slashes on Windows; the claim works in the platform's own spelling, and two spellings of one folder (case, short name) take the same locks.
export async function withWorkspaceClaim({ repository: givenRepository, worktree: givenWorktree, branch, owner }, action) {
  const repository = nativeGitPath(givenRepository)
  const worktree = nativeGitPath(givenWorktree)
  if (!path.isAbsolute(repository) || !path.isAbsolute(worktree) || !/^refs\/heads\/.+/u.test(branch) || typeof owner !== "string" || !owner) {
    throw Object.assign(new Error("Pass repository, worktree, branch and owner: exact resource claim requires repository, worktree, branch and owner"), { code: "workspace_claim_pass_repository_worktree_branch_and" })
  }
  if (!samePath(await fs.realpath(repository), repository)) throw Object.assign(new Error("Pass the canonical repository identity: claim repository identity is not canonical"), { code: "workspace_claim_pass_the_canonical_repository_identity" })
  const directory = path.join(repository, "desk-resource-claims")
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await fs.lstat(directory)).isDirectory()) throw Object.assign(new Error("Use a real directory for the claim: unsafe resource claim directory"), { code: "workspace_claim_use_a_real_directory_for" })
  const token = randomUUID()
  const record = JSON.stringify({ token, owner, repository, worktree, branch, pid: process.pid, start: await readProcessStart(process.pid) })
  const claims = []
  const assertHeld = async () => {
    for (const claim of claims) {
      const info = await fs.lstat(claim.file, EXACT)
      if (!info.isFile() || info.nlink !== 1n || !sameFile(info, claim) ||
          await fs.readFile(claim.file, "utf8") !== record) throw Object.assign(new Error("Run it again: exact resource claim changed; cleanup refused"), { code: "workspace_claim_run_it_again_exact_resource" })
    }
  }
  try {
    for (const identity of [`branch:${branch}`, `worktree:${foldPath(worktree)}`].sort()) {
      const file = path.join(directory, `${createHash("sha256").update(identity).digest("hex")}.lock`)
      let handle
      try {
        // A crash leaves its claim behind; one whose process is gone protects nobody.
        await clearAbandonedLock(file)
        handle = await fs.open(file, "wx", 0o600)
      } catch (error) {
        if (error.code === "EEXIST") throw Object.assign(new Error(`Release the claim or choose another resource: resource already claimed: ${identity}`), { code: "workspace_claim_release_the_claim_or_choose" })
        throw error
      }
      try {
        await handle.writeFile(record)
        const { dev, ino } = await handle.stat(EXACT)
        claims.push({ file, dev, ino })
      } finally { await handle.close() }
    }
    await assertHeld()
    return await action(assertHeld)
  } finally {
    // A replaced/unreadable claim is not ours to remove. Preserve it for exact
    // owner reconciliation, and never treat age or a reused PID as authority.
    await assertHeld()
    for (const claim of claims.reverse()) await fs.unlink(claim.file)
  }
}

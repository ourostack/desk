// A session opened in a linked desk checkout owns one PR head. Keep its authority and receipt local to the
// tool call: other sessions, sibling desks and background Git work must never inherit a process-wide switch.
import { AsyncLocalStorage } from "node:async_hooks"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { operationAnswer } from "../util/cas-commit.js"
import { readToolCommits, recordToolCommit } from "../util/tool-commits.js"
import { runner } from "./deliver.js"
import { publicationClient, publicationPolicy, repository } from "./pr-publication.js"
import { isStateBranchName } from "./state-branch.js"
import { publicationDeferred } from "./publication-mode.js"
import { updateSyncStatus } from "./sync-worker.js"

const calls = new AsyncLocalStorage()
export const worktreePublication = () => calls.getStore()

function requireSafe(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { code: "desk_worktree_blocked" })
}

function prepare(root, binding) {
  requireSafe(!["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"].some(key => process.env[key]),
    "Unset Git checkout overrides and reopen this worktree: Desk cannot verify which index Git would use.")
  const run = runner(spawnSync, root)
  const git = (args, timeout) => run(args, timeout, { GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" })
  const read = args => {
    const result = git(args)
    requireSafe(result.status === 0, `Run git ${args.join(" ")} in this worktree: Desk could not verify the checkout or its remote.`)
    return result.stdout.trim()
  }
  const branch = read(["symbolic-ref", "--quiet", "--short", "HEAD"])
  const ref = `refs/heads/${branch}`
  const base = read(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).replace(/^refs\/remotes\/origin\//u, "")
  requireSafe(isStateBranchName(branch) && branch !== base && isStateBranchName(base),
    "Switch to a named feature branch: Desk cannot open a pull request from the default branch.")
  const head = read(["rev-parse", "--verify", "HEAD"])
  const target = read(["rev-parse", "--verify", `refs/remotes/origin/${base}`])
  const checkLocal = () => {
    const location = read(["rev-parse", "--show-toplevel", "--absolute-git-dir", "HEAD"]).split("\n")
    requireSafe(path.resolve(location[0]) === root && path.resolve(location[1]) === binding.gitDir && location[2] === head &&
      read(["symbolic-ref", "--quiet", "HEAD"]) === ref && !operationAnswer(spawnSync, root) &&
      !["index.lock", "BISECT_LOG"].some(file => existsSync(path.join(binding.gitDir, file))),
    "Run git status and reopen the intended worktree: the checkout changed or a Git operation is in progress.")
  }
  const checkClean = () => {
    checkLocal()
    requireSafe(!read(["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]),
      "Check git status and preserve the changes before continuing. Desk needs a clean worktree. If a previous write was interrupted, check its pull request before repeating it.")
  }
  checkClean()
  const known = readToolCommits(root)
  requireSafe(git(["merge-base", "--is-ancestor", target, head]).status === 0 &&
    read(["rev-list", `${target}..${head}`]).split("\n").filter(Boolean).every(sha => known.has(sha)),
  `Start a clean branch at origin/${base}: this worktree has other commits or is behind.`)
  publicationPolicy(git, target)
  const address = read(["remote", "get-url", "--all", "origin"])
  requireSafe(!address.includes("\n") && address === read(["remote", "get-url", "--push", "--all", "origin"]),
    "Check git remote -v: Desk needs one origin with the same fetch and push address.")
  const repo = repository(address)
  const gh = publicationClient({ repo, root, spawnGit: spawnSync })
  const refs = ["--repo", repo.full, "--head", branch, "--base", base]
  const checkRemote = () => {
    const lines = read(["ls-remote", "--symref", "origin", "HEAD", ref]).split("\n")
    requireSafe(lines[0] === `ref: refs/heads/${base}\tHEAD` && lines[1] === `${target}\tHEAD` &&
      (lines[2] === `${head}\t${ref}` || (lines.length === 2 && head === target)),
    `Check git ls-remote --symref origin HEAD ${ref} and fetch origin: the remote default or worktree branch differs from this checkout.`)
  }
  const pull = expected => {
    const prs = gh(["pr", "list", ...refs, "--state", "open", "--json", "url,headRefName,headRefOid,baseRefName,state,isCrossRepository"])
    const pr = prs[0]
    requireSafe(Array.isArray(prs) && prs.length === 1 && pr.state === "OPEN" && pr.isCrossRepository === false &&
      pr.headRefOid === expected && pr.headRefName === branch && pr.baseRefName === base && pr.url?.startsWith(`https://${repo.full}/pull/`),
    `Check gh pr list --head ${branch}: Desk could not verify one open pull request from this branch to ${base}.`)
    return pr.url
  }
  checkRemote()
  const prior = head === target ? null : pull(head)
  checkClean()
  const expected = new Map()
  const relative = file => path.relative(root, file).split(path.sep).join("/")
  const listing = file => read(["--literal-pathspecs", "ls-files", "-v", "--", relative(file)])
  function capture(file, text) {
    const rel = relative(file)
    const entry = listing(file)
    requireSafe(!entry || entry.startsWith("H "), `Include ${rel} in this worktree's sparse checkout and verify the original before editing it.`)
    requireSafe(!read(["--literal-pathspecs", "status", "--porcelain", "--", rel]),
      `Inspect ${rel} before continuing: another writer changed it during this call.`)
    checkLocal()
    expected.set(file, text)
  }
  function beforeStage() {
    requireSafe(git(["diff", "--cached", "--quiet", head]).status === 0,
      "Inspect the staged changes before continuing: another writer changed the index during this call.")
  }
  const lane = { head, base, publish, capture, beforeStage, listing }
  function publish(top, commit) {
    try {
      checkRemote()
      checkLocal()
      requireSafe(path.resolve(top) === root && [...expected].every(([file, text]) => readFileSync(file, "utf8") === text) &&
        git(["diff", "--cached", "--quiet", commit]).status === 0 && git(["diff", "--quiet"]).status === 0,
        "Run git status: the staged paths or working files changed during the write.")
      requireSafe(git(["push", "--quiet", "--no-follow-tags", "--recurse-submodules=no", "origin", `${commit}:${ref}`], 60_000).status === 0,
        `Check git ls-remote origin ${ref}: Desk could not confirm the push.`)
      if (!prior) gh(["pr", "create", ...refs, "--title", "Update Desk cards", "--body", "Review the card changes on this worktree branch."], false)
      const url = pull(commit)
      checkLocal()
      requireSafe((!prior || prior === url) && git(["update-ref", "--no-deref", ref, commit, head]).status === 0,
        "Inspect the pull request and run git status: the pull request or local branch changed.")
      recordToolCommit(root, process.env, commit)
      lane.receipt = { branch, base, head: commit, url }
      return { ok: true, stderr: "", published: true, commit }
    } catch (error) {
      return { ok: false, readback: "unknown", publication: commit,
        stderr: `Check gh pr list --head ${branch} and git status. Preserve the staged files and do not repeat the write. ${error.message.split(";")[0].replace("Run it again: ", "")}` }
    }
  }
  return lane
}

export async function withWorktreePublication(root, binding, env, invoke) {
  requireSafe(!publicationDeferred(env), "Open this worktree with publication enabled: this session cannot push a pull request.")
  const lane = prepare(root, binding)
  const result = await calls.run(lane, invoke)
  if (!lane.receipt) return { ...result, desk_root: root }
  const { branch, url, head } = lane.receipt
  try {
    updateSyncStatus(root, env, { worktree_pr: lane.receipt })
  } catch {
    // The verified receipt still belongs in this reply if status storage is unavailable.
  }
  return { ...result, desk_root: root, desk_pr: lane.receipt, desk_pushed: true, desk_commit: head,
    desk_note: `Desk pushed ${branch} for review in pull request ${url}. Check the pull request for merge status.`,
    desk_commit_note: "desk_commit is the pull request head." }
}

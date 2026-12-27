// A session opened in a linked desk checkout owns one PR head. Keep its authority and receipt local to the
// tool call: other sessions, sibling desks and background Git work must never inherit a process-wide switch.
import { AsyncLocalStorage } from "node:async_hooks"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs"
import * as path from "node:path"
import { operationAnswer } from "../util/cas-commit.js"
import { resolveDeskRootWithSource } from "../util/paths.js"
import { readToolCommits, recordToolCommit } from "../util/tool-commits.js"
import { runner } from "./deliver.js"
import { batchPaths, publicationClient, publicationDifferences, publicationPolicy, repository } from "./pr-publication.js"
import { isStateBranchName } from "./state-branch.js"
import { publicationDeferred } from "./publication-mode.js"
import { updateSyncStatus } from "./sync-worker.js"
import { claimSavedCheckout, clearCheckout, recordedPublication, rememberCheckout } from "./unmerged-saves.js"

const calls = new AsyncLocalStorage()
export const worktreePublication = () => calls.getStore()

function requireSafe(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { code: "desk_worktree_blocked" })
}

function checkoutGit(root, spawnGit) {
  requireSafe(!["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"].some(key => process.env[key]),
    "Unset Git checkout overrides and reopen this worktree: Desk cannot verify which index Git would use.")
  const run = runner(spawnGit, root)
  const git = (args, timeout, input) => run(args, timeout, { GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" }, input)
  const read = args => {
    const result = git(args)
    requireSafe(result.status === 0, `Run git ${args.join(" ")} in this worktree: Desk could not verify the checkout or its remote.`)
    return result.stdout.trimEnd()
  }
  const repositoryOf = () => {
    const address = read(["remote", "get-url", "--all", "origin"])
    requireSafe(!address.includes("\n") && address === read(["remote", "get-url", "--push", "--all", "origin"]),
      "Check git remote -v: Desk needs one origin with the same fetch and push address.")
    return repository(address)
  }
  const pathsBetween = (from, to) => read(["diff-tree", "-r", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean)
  return { git, read, repositoryOf, pathsBetween }
}

const recordFailure = "Check free space and write access in Desk's state folder. Desk could not save the checkout record: writing the recovery file there failed, so Desk did not push."
const remoteFailure = (branch) => `Check git ls-remote --symref origin HEAD refs/heads/${branch}: the remote default or worktree branch differs from this checkout.`

function alreadyRemote() {
  throw Object.assign(new Error("Check the pull request and default branch without pushing. The remote already shows the saved change."), { code: "desk_worktree_already_remote" })
}

function remoteSnapshot(read, { branch, base, parent, baseHead, head }) {
  const ref = `refs/heads/${branch}`
  const [symref, target, ...heads] = read(["ls-remote", "--symref", "origin", "HEAD", ref]).split("\n")
  if (head && (target === `${head}\tHEAD` || heads.includes(`${head}\t${ref}`))) alreadyRemote()
  requireSafe(symref === `ref: refs/heads/${base}\tHEAD` && /^[0-9a-f]{40}(?:[0-9a-f]{24})?\tHEAD$/u.test(target) &&
    (heads.length === 0 ? parent === baseHead : heads.length === 1 && heads[0] === `${parent}\t${ref}`), remoteFailure(branch))
  return { tip: target.split("\t")[0], branchExists: heads.length === 1 }
}

function fetchBase(git, base) {
  return git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=", "origin", `refs/heads/${base}`], 60_000).status === 0
}

function cardScope(paths) {
  const scope = new Set(paths)
  // A first log can merge cleanly into a folder whose task was just archived.
  for (const file of paths) if (file.endsWith("/log.md")) scope.add(`${path.posix.dirname(file)}/task.md`)
  return scope
}

const pullFields = "number,url,state,headRefName,headRefOid,baseRefName,isCrossRepository,mergeCommit"
const objectId = value => typeof value === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(value)

function sameBranch(pr, { repo, branch, base }) {
  return pr.isCrossRepository === false && pr.headRefName === branch && pr.baseRefName === base &&
    Number.isSafeInteger(pr.number) && pr.number > 0 && pr.url === `https://${repo}/pull/${pr.number}`
}

function firstPull(git, gh, save, expected, remote) {
  const { repo, branch, head, baseHead } = save
  // A full list could hide a conflict. Leave room for the new PR on readback.
  const limit = 100 + expected
  const prs = gh(["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--limit", String(limit), "--json", pullFields])
  requireSafe(save.url === null && Array.isArray(prs), remote)
  if (expected === 0 && prs.some(pr => pr?.headRefOid === head)) alreadyRemote()
  requireSafe(prs.length < limit && new Set(prs.map(pr => pr?.number)).size === prs.length, remote)
  const candidates = prs.filter(pr => {
    // A different head alone could still contain the save. Only ignore a merge already in its parent.
    if (pr?.state !== "MERGED" || pr.headRefOid === head) return true
    const merge = pr.mergeCommit?.oid
    return !(sameBranch(pr, save) && objectId(pr.headRefOid) && objectId(merge) &&
      git(["merge-base", "--is-ancestor", merge, baseHead]).status === 0)
  })
  requireSafe(candidates.length === expected, remote)
  return candidates[0]
}

// Keep the original parent for checkout recovery. Only the PR base may advance, and none of
// the paths in this PR (including earlier writes on the same branch) may have changed there.
function checkBeforePush({ read, git, gh, save, resuming }) {
  const { branch, base, baseHead, parent, head, branchExists } = save
  const remote = remoteFailure(branch)
  const snapshot = remoteSnapshot(read, save)
  requireSafe(snapshot.branchExists === branchExists, remote)
  const { tip } = snapshot
  if (tip !== baseHead) {
    requireSafe(fetchBase(git, base) && git(["merge-base", "--is-ancestor", baseHead, tip]).status === 0, remote)
    const touched = batchPaths(git, baseHead, head)
    const admission = [".desk", "_meta/crew.json", "_meta/desks.md", "_meta/desk.json"]
    const scope = cardScope(touched ?? [])
    if (touched?.length && publicationDifferences(git, head, tip, scope)?.length === 0) alreadyRemote()
    requireSafe(touched?.length && publicationDifferences(git, baseHead, tip, new Set([...scope, ...admission]))?.length === 0,
      `Compare the saved files and publication policy with ${base}. A path changed on ${base} or Git could not verify it.`)
  }
  if (tip === baseHead && !resuming) return
  publicationPolicy(git, tip)
  if (parent === baseHead) {
    firstPull(git, gh, save, 0, `Check gh pr list --state all --head ${branch}. Desk could not verify that this is a new pull request.`)
  } else {
    const prior = recordedPull(git, gh, { ...save, head: parent }, remote)
    requireSafe(prior.state === "OPEN", remote)
  }
  const latest = remoteSnapshot(read, save)
  requireSafe(latest.tip === tip && latest.branchExists === branchExists, remote)
}

function pushBranch(git, gh, { head, branch, repo, base, url, branchExists, parent }) {
  const ref = `refs/heads/${branch}`
  // The exact lease allows only creation or a single step from the verified parent.
  // A plain fast-forward push would recreate a branch deleted after our last read.
  const lease = `--force-with-lease=${ref}:${branchExists ? parent : ""}`
  const push = git(["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", lease, "origin", `${head}:${ref}`], 60_000)
  requireSafe(push.status === 0 && !push.error && !push.signal &&
    push.stdout.split("\n").some(line => line.startsWith(`${branchExists ? " " : "*"}\t${head}:${ref}\t`)),
    `Check git ls-remote origin ${ref}: Desk could not confirm the push.`)
  if (!url) gh(["pr", "create", "--repo", repo, "--head", branch, "--base", base, "--title", "Update Desk cards", "--body", "Review the card changes on this worktree branch."], false)
}

function prepare(root, binding, env) {
  const { git, read, repositoryOf, pathsBetween } = checkoutGit(root, spawnSync)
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
  const repo = repositoryOf()
  const gh = publicationClient({ repo, root, spawnGit: spawnSync })
  const refs = ["--repo", repo.full, "--head", branch, "--base", base]
  const pull = expected => {
    const prs = gh(["pr", "list", ...refs, "--state", "open", "--json", "url,headRefName,headRefOid,baseRefName,state,isCrossRepository"])
    const pr = prs[0]
    requireSafe(Array.isArray(prs) && prs.length === 1 && pr.state === "OPEN" && pr.isCrossRepository === false &&
      pr.headRefOid === expected && pr.headRefName === branch && pr.baseRefName === base && pr.url?.startsWith(`https://${repo.full}/pull/`),
    `Check gh pr list --head ${branch}: Desk could not verify one open pull request from this branch to ${base}.`)
    return pr.url
  }
  const initial = remoteSnapshot(read, { branch, base, parent: head, baseHead: target })
  requireSafe(initial.tip === target, remoteFailure(branch))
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
    const publication = { kind: "linked", head: commit, parent: head, base, baseHead: target, branch, branchExists: initial.branchExists, repo: repo.full, url: prior }
    const stopped = (error, recoverable) => {
      const alreadyRemote = error.code === "desk_worktree_already_remote"
      return { ok: false, readback: alreadyRemote ? "unknown" : "absent", publication: commit, beforePush: publication, recoverable, linkedRoot: root,
        alreadyRemote, stderr: `Keep the staged files and do not repeat the write. Desk stopped before pushing. ${error.message}` }
    }
    let pushStarted = false
    try {
      requireSafe(repositoryOf().full === repo.full, "Check git remote -v. The origin changed during the write.")
      requireSafe(read(["rev-list", "--parents", "-1", commit]) === `${commit} ${head}`, "Check git log. Desk could not verify the saved commit's parent.")
      // Save a stopped write only if this checkout still holds exactly the change we made.
      let blocked
      try { checkBeforePush({ read, git, gh, save: publication }) } catch (error) { blocked = error }
      checkLocal()
      requireSafe(repositoryOf().full === repo.full && path.resolve(top) === root && [...expected].every(([file, text]) => readFileSync(file, "utf8") === text) &&
        git(["diff", "--cached", "--quiet", commit]).status === 0 && git(["diff", "--quiet"]).status === 0 &&
        !read(["ls-files", "--others", "--exclude-standard", "-z"]),
        "Run git status and git remote -v: the checkout, staged paths or working files changed during the write.")
      const paths = pathsBetween(head, commit)
      const checkout = { top, branch, gitDir: binding.gitDir, paths, disk: captureFiles({ root, git, read, paths }) }
      requireSafe(rememberCheckout({ root, env, publication, checkout, pending: blocked && blocked.code !== "desk_worktree_already_remote" }), recordFailure)
      if (blocked) return stopped(blocked, true)
      pushStarted = true
      pushBranch(git, gh, publication)
      const url = pull(commit)
      checkLocal()
      requireSafe((!prior || prior === url) && git(["update-ref", "--no-deref", ref, commit, head]).status === 0,
        "Inspect the pull request and run git status: the pull request or local branch changed.")
      recordToolCommit(root, process.env, commit)
      lane.receipt = { branch, base, head: commit, url }
      return { ok: true, stderr: "", published: true, commit }
    } catch (error) {
      if (!pushStarted) return stopped(error, false)
      return { ok: false, readback: "unknown", publication: commit, recoverable: true, linkedRoot: root,
        stderr: `Check gh pr list --head ${branch} and git status. Preserve the staged files and do not repeat the write. ${error.message.split(";")[0].replace("Run it again: ", "")}` }
    }
  }
  return lane
}

const changed = "Run git status and preserve the edits. The index or files differ from the recorded publication."

// Git's clean filters can hide a later edit, or normalize the original bytes (e.g. CRLF).
// Pin what was on disk before the push, reading a link's target without following it.
function captureFiles({ root, git, read, paths, expected }) {
  const entries = read(["--literal-pathspecs", "ls-files", "-v", "--stage", "-z", "--", ...paths])
  const deleted = new Set(paths)
  const disk = Object.create(null)
  const omitted = []
  for (const entry of entries.split("\0").filter(Boolean)) {
    const file = entry.slice(entry.indexOf("\t") + 1)
    const flag = entry[0]
    requireSafe(deleted.delete(file), changed)
    const absolute = path.join(root, file)
    const stat = lstatSync(absolute, { throwIfNoEntry: false })
    if (flag === "S" && !stat) {
      omitted.push(file)
      continue
    }
    requireSafe(flag === "H" && (stat?.isFile() || stat?.isSymbolicLink()), changed)
    const bytes = stat.isSymbolicLink() ? readlinkSync(absolute, { encoding: "buffer" }) : readFileSync(absolute)
    disk[file] = `${stat.mode}:${createHash("sha256").update(bytes).digest("hex")}`
    requireSafe(!expected || disk[file] === expected[file], changed)
  }
  if (omitted.length) {
    // A manually set skip-worktree bit does not prove an intentional omission.
    const included = git(["sparse-checkout", "check-rules", "-z"], undefined, `${omitted.join("\0")}\0`)
    requireSafe(read(["config", "--bool", "core.sparseCheckout"]) === "true" && included.status === 0 && !included.stdout, changed)
  }
  requireSafe([...deleted].every(file => !lstatSync(path.join(root, file), { throwIfNoEntry: false })), changed)
  return disk
}

function recordedPull(git, gh, save, remote) {
  const { head, parent, baseHead, url, repo } = save
  let pr
  if (parent === baseHead) {
    // A lost create response has no PR number. Do not choose between multiple possible receipts.
    pr = firstPull(git, gh, save, 1, remote)
  } else {
    const prefix = `https://${repo}/pull/`
    const number = String(url).slice(prefix.length)
    requireSafe(/^[1-9]\d*$/u.test(number) && url === prefix + number, remote)
    pr = gh(["pr", "view", number, "--repo", repo, "--json", pullFields])
    requireSafe(pr?.url === url, remote)
  }
  requireSafe(["OPEN", "MERGED"].includes(pr?.state) && sameBranch(pr, save) && pr.headRefOid === head, remote)
  return pr
}

export function recoverWorktreePublication({ root, env, save, spawnGit, publishSaved, pending, onDispatch }) {
  const { branch, base, baseHead, parent, head, checkout } = save
  const { read, git, repositoryOf, pathsBetween } = checkoutGit(root, spawnGit)
  const ref = `refs/heads/${branch}`
  const local = "Run git status in the original worktree. The branch, checkout or publication record changed."
  const previous = read(["rev-parse", "--verify", "HEAD"])
  const checkLocal = () => {
    const binding = resolveDeskRootWithSource({ explicitRoot: root, env }).worktree
    const repo = repositoryOf()
    requireSafe(repo.full === save.repo, "Check git remote -v. This origin differs from the recorded repository.")
    requireSafe(binding && binding.gitDir === checkout.gitDir && read(["symbolic-ref", "--quiet", "HEAD"]) === ref &&
      read(["rev-parse", "--verify", "HEAD"]) === previous &&
      read(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]) === `refs/remotes/origin/${base}` &&
      JSON.stringify(recordedPublication({ root, env, head, pending })) === JSON.stringify(save), local)
    requireSafe(!operationAnswer(spawnGit, root) && !existsSync(path.join(binding.gitDir, "BISECT_LOG")),
      "Run git status and finish the Git operation before retrying recovery.")
    return repo
  }
  requireSafe([parent, head].includes(previous) && checkout.disk && isStateBranchName(branch) && isStateBranchName(base) && branch !== base &&
    read(["rev-list", "--parents", "-1", head]) === `${head} ${parent}` &&
    git(["merge-base", "--is-ancestor", baseHead, parent]).status === 0, local)
  const repo = checkLocal()
  const paths = pathsBetween(parent, head)
  requireSafe(paths.length && JSON.stringify(paths) === JSON.stringify(checkout.paths), local)
  const gh = publicationClient({ repo, root, spawnGit })
  const remote = `Check gh pr list --state all --head ${branch} and git ls-remote --symref origin HEAD ${ref}. Desk could not verify the recorded pull request.`
  const checkUnchanged = (...scope) => {
    for (const args of [["--cached", head], []])
      requireSafe(git(["--literal-pathspecs", "diff", "--quiet", "--ignore-submodules=none", ...args, ...scope]).status === 0, changed)
    captureFiles({ root, git, read, paths, expected: checkout.disk })
  }
  const verifyAndClaim = () => {
    checkUnchanged()
    requireSafe(!read(["ls-files", "--others", "--exclude-standard", "-z"]), changed)
    checkLocal()
    // Consume the send permission before dispatch, or after verifying another writer's PR.
    if (!pending) return
    requireSafe(!existsSync(path.join(checkout.gitDir, "index.lock")), local)
    try { claimSavedCheckout({ root, env, head }) } catch {
      requireSafe(false, "Check the checkout receipt and access to Desk’s state folder. This attempt did not push. Verify the remote before retrying this command.")
    }
    pending = false
  }
  if (publishSaved) {
    requireSafe(pending && !publicationDeferred(env) && previous === parent, local)
    checkBeforePush({ read, git, gh, save, resuming: true })
    verifyAndClaim()
    onDispatch()
    pushBranch(git, gh, save)
  }
  const pr = recordedPull(git, gh, save, remote)
  const merged = pr.state === "MERGED"
  if (merged) requireSafe(fetchBase(git, base), remote)
  const [symref, target, ...heads] = read(["ls-remote", "--symref", "origin", "HEAD", ref]).split("\n")
  requireSafe(symref === `ref: refs/heads/${base}\tHEAD` && /^[0-9a-f]{40}(?:[0-9a-f]{24})?\tHEAD$/u.test(target) &&
    ((merged && !heads.length) || (heads.length === 1 && heads[0] === `${head}\t${ref}`)), remote)
  const tip = target.split("\t")[0]
  if (merged) {
    // A squash does not contain the PR head. Require GitHub's exact merge on this default
    // branch, then compare the PR's net paths and this operation's deletions at both commits.
    const merge = pr.mergeCommit?.oid
    requireSafe(objectId(merge) &&
      git(["merge-base", "--is-ancestor", baseHead, merge]).status === 0 &&
      git(["merge-base", "--is-ancestor", merge, tip]).status === 0, remote)
    const scope = cardScope([...paths, ...pathsBetween(baseHead, head)])
    for (const commit of [merge, tip]) requireSafe(git(["--literal-pathspecs", "diff", "--quiet", "--ignore-submodules=none", head, commit, "--", ...scope]).status === 0,
      `Compare the published paths with ${pr.url} and origin/${base}. The merge or default branch differs.`)
  }
  verifyAndClaim()
  // Desk takes no lock: Git moves the branch only from the recorded parent, and what another writer did meanwhile is read afterwards.
  if (previous === parent) requireSafe(git(["update-ref", "--no-deref", ref, head, parent]).status === 0, local)
  requireSafe(read(["rev-parse", "--verify", "HEAD"]) === head && read(["symbolic-ref", "--quiet", "HEAD"]) === ref, local)
  recordToolCommit(root, process.env, head)
  checkUnchanged("--", ...paths)
  try {
    updateSyncStatus(root, env, { worktree_pr: { branch, base, head, url: pr.url } })
    clearCheckout({ root, env, save })
  } catch {
    requireSafe(false, "The branch already matches the publication. Restore access to Desk’s state folder and retry this recovery command.")
  }
  const next = merged || tip !== baseHead
    ? `For the next change, run git fetch origin and git switch -c <unused-branch> origin/${base}.`
    : "Continue with the next change on this branch."
  return `sync-push.js: reconciled ${branch} with ${head} on the ${merged ? "merged" : "open"} pull request ${pr.url}. ${publishSaved ? "Desk pushed the saved commit." : "Nothing was pushed."} ${next}`
}

export async function withWorktreePublication(root, binding, env, invoke) {
  requireSafe(!publicationDeferred(env), "Open this worktree with publication enabled: this session cannot push a pull request.")
  const lane = prepare(root, binding, env)
  const result = await calls.run(lane, invoke)
  if (!lane.receipt) return { ...result, desk_root: root }
  const { branch, url, head } = lane.receipt
  try {
    updateSyncStatus(root, env, { worktree_pr: lane.receipt })
    clearCheckout({ root, env, save: { kind: "linked", head } })
  } catch {
    // The verified receipt still belongs in this reply if status storage is unavailable.
  }
  return { ...result, desk_root: root, desk_pr: lane.receipt, desk_push: "pull_request", desk_pushed: true, desk_commit: head,
    desk_note: `Desk pushed ${branch} for review in pull request ${url}. Check the pull request for merge status.`,
    desk_commit_note: "desk_commit is the pull request head." }
}

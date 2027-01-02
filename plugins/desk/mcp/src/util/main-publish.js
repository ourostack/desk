// A session bound to a linked desk worktree publishes the scoped capture through its branch's PR.
// Other feature checkouts publish to the remote default branch as described below.
//
// A worktree cannot switch to the default branch while the main checkout holds it, so Desk does not commit on the
// worktree's own branch. The files are staged as usual in the worktree, then one commit is built on the remote's
// default branch from those staged entries. A private index in the worktree's own Git folder does the building, so the
// main checkout is never touched. The commit is published the way delivery publishes: through the pull-request policy
// when the repository has one, otherwise by a fast-forward push. A rejected push means the remote moved, so the commit
// is rebuilt on the new default branch a bounded number of times.
//
// Once the card is published the worktree catches up (`catchUp`). desk_save opts into keeping a committed local capture
// when that would overwrite earlier work; other card tools retain their existing unstage-only behavior. A local commit
// failure is reported separately from successful publication. A call
// that was cut off after the remote took the commit is read back from the remote, so a landed write is never reported
// as a failure.
//
// `spawnGit` is a test seam over `spawnSync`; real callers never pass it.

import { spawnSync } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import { randomBytes } from "node:crypto"
import * as path from "node:path"

import { gitEnv, lostToCheckout, protectedArchivePaths } from "../runtime/deliver.js"
import { fastGitAnswer, writeGitDir } from "../runtime/fast-refs.js"
import { SHELF_FILE } from "../runtime/lessons-shelf.js"
import { REBASE_HELD, rebaseDir } from "./rebase.js"
import { publicationDeferred } from "../runtime/publication-mode.js"
import { commandArgument, publicationPolicy, publicationRecovery, publishPullRequest } from "../runtime/pr-publication.js"
import { stoppable } from "../runtime/spawn-git-sync.js"
import { worktreePublication } from "../runtime/worktree-publication.js"
import { abandonedComment, closeSaved, rememberCheckout, savesFor, settleSaves, settlementDiagnostic } from "../runtime/unmerged-saves.js"
import { COMMIT_RETRY_TIMEOUT_MS, commitIndexPaths, literalPath } from "./git-stage.js"
import { readOnlyEnv } from "./read-only-git.js"
import { detailsAndPath, indexMerge, operationAnswer, readCurrentBranch, same, treeLines } from "./cas-commit.js"
import { NEWER_TEXT_FILE, rememberVersion, saveEnded, takeNewerText } from "./newer-text.js"
import { gitUnderWay, lineOf, mergingIn, movedMeanwhile, pushedMeanwhile, rememberPublished, rememberSent } from "./pushed-meanwhile.js"
import { readToolCommits, recordToolCommit } from "./tool-commits.js"
import { isLinkedCheckout } from "./paths.js"
import { redactCredentialLikeText } from "./redact.js"

const GIT_TIMEOUT_MS = 10_000
const NETWORK_TIMEOUT_MS = 60_000
const PUSH_ATTEMPTS = 3
const REMOTE = "origin"
const PRIVATE_INDEX = "desk-publish-index"
const REJECTED = /rejected|non-fast-forward|fetch first|failed to push/iu

const isRealGit = (spawnGit) => spawnGit === spawnSync || spawnGit?.real === spawnSync

function runner(spawnGit, cwd, env) {
  return (args, timeout = GIT_TIMEOUT_MS, input = undefined) => {
    const result = (isRealGit(spawnGit) ? fastGitAnswer(cwd, args) : null) ?? stoppable(spawnGit)("git", ["-C", cwd, ...args], { windowsHide: true, encoding: "utf8", timeout, env, input, maxBuffer: 64 * 1024 * 1024 })
    const interrupted = result.status === null || Boolean(result.error || result.signal)
    return {
      status: interrupted ? null : result.status,
      stdout: typeof result.stdout === "string" ? result.stdout : "",
      stderr: typeof result.stderr === "string" ? result.stderr : "",
      timedOut: interrupted,
    }
  }
}

/**
 * The default branch a card write must publish to, when the checkout at `root` is on a different named branch; null when
 * the checkout's own branch is the target, when it is detached, or when the remote names no default branch.
 */
export function defaultBranchForPublication(root, spawnGit, { includeCurrent = false } = {}) {
  // A deferred write commits on its own branch. Archive safety still reads the remote's recorded readers.
  if (!includeCurrent && publicationDeferred()) return null
  const lane = worktreePublication()
  if (lane) return lane.base
  const git = runner(spawnGit, root, gitEnv())
  const head = git(["symbolic-ref", "--quiet", "--short", "HEAD"])
  if (head.status !== 0 || head.stdout.trim() === "") return null
  if (isRealGit(spawnGit)) {
    const refPath = fastGitAnswer(root, ["rev-parse", "--git-path", `refs/remotes/${REMOTE}/HEAD`])
    if (refPath !== null && !existsSync(refPath.stdout.trim())) return null
  }
  const remote = git(["symbolic-ref", "--quiet", "--short", `refs/remotes/${REMOTE}/HEAD`])
  const name = remote.status === 0 ? remote.stdout.trim() : ""
  if (!name.startsWith(`${REMOTE}/`)) return null
  const branch = name.slice(REMOTE.length + 1)
  return !includeCurrent && branch === head.stdout.trim() ? null : branch
}

/**
 * True when Desk's commits for this checkout are published to the default branch by `publishCardCommit`, and its own upstream
 * is not that checkout's branch (a worktree on a feature branch, with no upstream or tracking main). The push worker has nothing
 * to deliver for such a checkout.
 */
export function deliveryIsPublication(root, spawnGit = spawnSync) {
  if (defaultBranchForPublication(root, spawnGit) === null) return false
  const git = runner(spawnGit, root, gitEnv())
  const branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim()
  const merge = git(["config", `branch.${branch}.merge`]).stdout.trim()
  return merge !== `refs/heads/${branch}`
}

/** True when the push worker can finish a save that was cut off here. It never runs for a linked worktree, and on a checkout that publishes each save, a commit made later would stay on that branch. */
export function finishesSavesLater(root, spawnGit = spawnSync) {
  return !isLinkedCheckout(root) && !deliveryIsPublication(root, spawnGit)
}

/** The commit the remote's default branch holds when it contains `commit`, else null. Reads the remote, so a cut-off call is judged by what landed. */
function landedOn(git, commit, defaultBranch, fetchedRef) {
  const fetched = git(["fetch", "--quiet", "--no-tags", "--refmap=", REMOTE, `+refs/heads/${defaultBranch}:${fetchedRef}`], NETWORK_TIMEOUT_MS)
  if (fetched.status !== 0) return null
  const target = git(["rev-parse", "--verify", `${fetchedRef}^{commit}`])
  return target.status === 0 && git(["merge-base", "--is-ancestor", commit, target.stdout.trim()]).status === 0 ? target.stdout.trim() : null
}

// A feature write builds one commit on the remote base. Advance only its original branch from that exact
// parent, and only if the fetched tree and the index both equal the complete published tree.
export function recoverCardPublication({ save, spawnGit }) {
  const { head, base, checkout: { top, branch, paths } } = save
  const git = runner(spawnGit, top, { ...readOnlyEnv(gitEnv()), GIT_NO_REPLACE_OBJECTS: "1" })
  const local = "Run git status in the original worktree and preserve all changes: the branch, index or files no longer match the recorded publication."
  if (!branch || !Array.isArray(paths) || !paths.length || process.env.GIT_INDEX_FILE || defaultBranchForPublication(top, spawnGit) !== base) return local
  // Content admission on the next write reads the tracking ref, which may still predate the merge.
  const target = landedOn(git, head, base, `refs/remotes/${REMOTE}/${base}`)
  const remote = git(["ls-remote", "--symref", REMOTE, "HEAD"], NETWORK_TIMEOUT_MS)
  if (!target || remote.status !== 0 || remote.stdout.trim() !== `ref: refs/heads/${base}\tHEAD\n${target}\tHEAD`)
    return `Check ${save.url} and retry recovery only after it merges: Desk could not verify the publication on origin/${base}.`
  const changed = git(["diff-tree", "-r", "--name-only", "--no-renames", "-z", `${head}^`, head])
  if (changed.status !== 0 || !same(changed.stdout.split("\0").filter(Boolean).sort(), [...paths].sort()) ||
      git(["diff", "--quiet", head, target]).status !== 0) return local
  const dir = git(["rev-parse", "--absolute-git-dir"])
  if (dir.status !== 0 || !path.isAbsolute(dir.stdout.trim())) return local
  if (operationAnswer(spawnGit, top) || existsSync(path.join(dir.stdout.trim(), "BISECT_LOG"))) return "Run git status and finish the Git operation before retrying recovery."
  // Git's stat cache and clean filters can hide a later edit. Compare the files themselves too.
  const matches = (...scope) => {
    if ([["--cached", head], []].some((args) => git(["--literal-pathspecs", "diff", "--quiet", ...args, ...scope]).status !== 0)) return false
    const hashes = git(["hash-object", "--no-filters", "--", ...paths])
    const raw = hashes.stdout.trim().split("\n").map((sha, i) => `100644 ${sha}\t${paths[i]}`).sort()
    return hashes.status === 0 && same(treeLines(spawnGit, top, head, paths), raw)
  }
  const parent = git(["rev-parse", "--verify", `${head}^`])
  if (parent.status !== 0 || !matches() || readCurrentBranch(spawnGit, top).branch !== branch) return local
  // Desk takes no lock: Git moves the branch only from the recorded parent, and what another writer did meanwhile is read afterwards.
  git(["update-ref", "--no-deref", "-m", "desk: reconcile published card", `refs/heads/${branch}`, target, parent.stdout.trim()])
  const after = git(["rev-parse", "--verify", "HEAD"])
  if (after.status !== 0 || after.stdout.trim() !== target || readCurrentBranch(spawnGit, top).branch !== branch)
    return "Run git status and git log -1 before trying anything else: Desk could not confirm the branch update."
  return matches("--", ...paths) ? null
    : `Run git status and preserve all changes: ${branch} is now at the published commit, but another writer changed the index or files of the published card. Retry recovery once they match that commit.`
}

/**
 * Brings the checkout up to the commit it just published, so the card it staged is not left staged against an older HEAD.
 * A branch that is behind the published commit fast-forwards to it (refused when that would overwrite local changes, ignored files included).
 * Otherwise reports why the branch cannot follow, leaving the index for publishedAnswer to reconcile according to its caller.
 */
function catchUp(git, target, { root, spawnGit, moveBranch }) {
  const read = git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
  const head = read.stdout.trim()
  if (read.status !== 0 || head === "") return { state: "behind", reason: "head_unread" }
  if (head === target) return { state: "current" }
  const ancestor = git(["merge-base", "--is-ancestor", head, target])
  if (ancestor.status !== 0) return { state: "behind", reason: ancestor.status === 1 ? "diverged" : "ancestry_unread" }
  const inWay = lostToCheckout({ root, from: head, to: target, spawnGit, env: {} })
  if (rebaseDir(writeGitDir(root))) return { state: "behind", reason: "rebase" }
  if (moveBranch && readCurrentBranch(spawnGit, root).branch !== moveBranch) return { state: "behind", reason: "branch_changed" }
  return inWay?.length === 0 && git(["merge", "--ff-only", "--quiet", target], NETWORK_TIMEOUT_MS).status === 0
    ? { state: "caught_up" }
    : { state: "behind", reason: "local_changes", ...(inWay?.length ? { paths: inWay } : {}) }
}

// Compare the captured blobs, even when Git would not recognize the rename. The full comparison stays in the recovery step.
function movedCardConflict({ git, top, relPaths, remoteRef, changed, folders, entries }) {
  const [meta, file] = detailsAndPath(changed)
  const [from, to] = folders
  let target = file.startsWith(`${from}/`) ? to + file.slice(from.length) : file
  if (target === `${to}/task.md` && !entries.has(target) && entries.has(`${to}/merged-task.md`)) target = `${to}/merged-task.md`
  const staged = entries.get(target)
  const files = [...new Set([file, target])]
  let detail = "There is no matching staged card"
  if (staged) {
    const diff = git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0", meta.split(" ")[1], staged.sha])
    const hunks = diff.stdout.split(/^@@ .*@@.*$/mu).slice(1).join("\n").split("\n")
    const side = (sign) => {
      const text = hunks.filter(line => line.startsWith(sign)).map(line => redactCredentialLikeText(line.slice(1))).join("\n")
      return JSON.stringify(text.length > 400 ? `${text.slice(0, 400)}...` : text)
    }
    detail = diff.status === 0 && hunks.some(line => /^[+-]/u.test(line))
      ? `On the default branch: ${side("-")}; staged here: ${side("+")}` : "See the full comparison in the recovery step"
  }
  const again = "Keep the staged move. Reconcile both versions on a checkout of the latest default branch. If the destination is occupied, check whether the task already moved before retrying"
  return {
    ...fail(relPaths, `${file} on the default branch differs from the staged move. ${detail}`, "the source changed or the destination is occupied",
      "compare both paths with commit.route_around.steps[0]", `the move was not published. ${again}`),
    newer: { top, files, remoteRef, again, staged: true },
  }
}

// A rewind can drop the change from the default branch's history. Check the last tip this
// branch actually followed, not just the last fetch (which may already be past the rewind).
function movedChanges(git, folders, base, onto, remoteRef, branch) {
  const changes = movedMeanwhile(git, folders, base, onto)
  if (changes === null) return null
  const fork = git(["merge-base", "--fork-point", remoteRef, base])
  if (fork.status !== 0 && fork.status !== 1) return null
  let tip = fork.stdout.trim()
  if (base !== onto && tip !== base) {
    // The tracking reflog may have expired before the next fetch. The local branch also records
    // when it took in the upstream tip. Its own commits (including a brand-new task) don't count.
    const upstream = remoteRef.slice("refs/remotes/".length)
    const history = git(["reflog", "show", "--format=%H", "--fixed-strings", `--grep-reflog=merge ${upstream}: Fast-forward`,
      `--grep-reflog=branch: Created from ${upstream}`, `--grep-reflog=reset: moving to ${upstream}`, "-1", `refs/heads/${branch}`])
    if (history.status !== 0) return null
    const followed = history.stdout.trim()
    if (followed && followed !== tip) {
      const related = git(["merge-base", "--is-ancestor", followed, base]).status
      const newer = tip ? git(["merge-base", "--is-ancestor", tip, followed]).status : 0
      if (![related, newer].every(status => status === 0 || status === 1)) return null
      if (related === 0 && newer === 0) tip = followed
    }
  }
  if (tip && tip !== onto) {
    const diff = git(["--literal-pathspecs", "diff", "--name-only", "--no-renames", "--no-relative", "--ignore-submodules=none", "-z", tip, onto, "--", ...folders])
    if (diff.status !== 0) return null
    for (const file of diff.stdout.split("\0").filter(Boolean)) if (!changes.has(file)) changes.set(file, null)
  }
  return changes
}

function publishedAnswer(git, target, { root, relPaths, entries, message, spawnGit, wanted, keepLocal, moveBranch }, receipt = target) {
  const published = treeLines(spawnGit, root, receipt, relPaths)
  if (!same(published, wanted))
    return fail(relPaths, published === null ? "Git returned no readable tree for the published receipt" : "the published receipt does not hold the captured files", published === null ? "git ls-tree failed or timed out" : "the receipt's modes and blob IDs differ from the saved capture", `git -C ${root} show ${receipt}`, "the save may already be published; read it back before retrying", "unknown")
  if (moveBranch && readCurrentBranch(spawnGit, root).branch !== moveBranch) return { ok: true, stderr: "", published: true, commit: receipt }
  const checkout = catchUp(git, target, { root, spawnGit, moveBranch })
  if (checkout.state === "behind" && !keepLocal) {
    const current = git(["ls-files", "-s", "-z", "--full-name", "--", ...relPaths])
    const held = current.stdout.split("\0").filter(Boolean).map((record) => {
      const [meta, file] = detailsAndPath(record)
      return `${meta.split(" ").slice(0, 2).join(" ")}\t${file}`
    }).sort()
    if (current.status === 0 && same(held, wanted) && !rebaseDir(writeGitDir(root))) {
      if (moveBranch) {
        const original = treeLines(spawnGit, root, "HEAD", relPaths)
        const unstage = original && indexMerge(spawnGit, root, wanted, original)
        if (unstage && readCurrentBranch(spawnGit, root).branch === moveBranch && !rebaseDir(writeGitDir(root))) git(unstage)
      } else git(["reset", "--quiet", "--", ...relPaths])
    }
    return { ok: true, stderr: "", published: true, commit: receipt }
  }
  if (checkout.state === "behind") {
    // A divergent branch cannot fast-forward without losing its earlier work. Commit only the already published capture
    // locally, through the same hook/CAS path as every index write, so archive can qualify its companions against HEAD.
    const branch = git(["symbolic-ref", "--short", "-q", "HEAD"])
    const local = branch.status === 0 && branch.stdout.trim() !== ""
      ? commitIndexPaths(root, relPaths, entries, message, spawnGit, branch.stdout.trim(), { budgetMs: COMMIT_RETRY_TIMEOUT_MS })
      : { ok: false, stderr: "The checkout branch could not be read" }
    if (local.ok) return {
      ok: true, stderr: "", published: true, commit: receipt,
      checkout: { state: "saved_locally", reason: checkout.reason, ...(checkout.paths ? { paths: checkout.paths } : {}) },
      checkout_note: "The save is published and also committed on this checkout's branch. Earlier local work was preserved; this branch has not been replaced with the remote's history.",
    }
    checkout.local_commit = { status: local.readback === "unknown" ? "unknown" : "failed", reason: local.stderr }
  }
  return {
    ok: true, stderr: "", published: true, commit: receipt,
    ...(checkout.state === "behind" ? {
      checkout,
      checkout_note: "The remote save succeeded, but the local commit failed. Inspect checkout.local_commit, preserve staged bytes and resolve that Git failure before expecting HEAD to contain the save.",
    } : {}),
  }
}

function fail(relPaths, what, cause, look, keep, readback = "absent") {
  const files = relPaths.join(", ")
  return { ok: false, readback, stderr: `Desk did not commit ${files}: ${what}. Probable cause: ${cause}. Look further: ${look}. Keep working: ${keep}` }
}

// Said by a tool whose save took in another session's text, because the file now holds more than the caller wrote.
function joinedAnswer({ joined, brought, over }, defaultBranch) {
  const notes = [...brought.values()].map(({ home, file, committed }) => `Read ${home} again before you edit it: it now also holds the entries ${defaultBranch} had in ${file}${committed ? ", and what this branch had already committed in it is published too" : ""}.`)
  const quoted = (lines) => JSON.stringify(shown(lines.join("\n")))
  const replaced = [...over.values()].map(({ file, commit, lines, removed }) => {
    const change = [lines.length > 0 && `added ${quoted(lines)}`, removed.length > 0 && `took out ${quoted(removed)}`].filter(Boolean).join(" and ")
    const at = `${commit.slice(0, 12)}:${file}`.replaceAll("'", "'\\''")
    return `In ${file}, this branch had ${change}, and ${defaultBranch} reads differently there, so ${defaultBranch}'s text was kept. If the branch's edit should stand, make only that edit again in the file as it is now, taking out what it took out, and save. \`git show '${at}'\` has the branch's version.`
  })
  if (joined.size > 0) notes.unshift(`Read ${[...joined].join(", ")} again before you edit it: another session had changed it on ${defaultBranch}, so Desk ${over.size === 0 ? "kept both changes and saved them together" : "saved this together with that text"}.`)
  notes.push(...replaced)
  return notes.length === 0 ? {} : { merge_note: notes.join(" ") }
}

const rawChanges = (text) => [...text.matchAll(/:\d+ \d+ \S+ (\S+) [A-Z]\0([^\0]+)/gu)].map(([, sha, file]) => ({ file, change: `${sha} ${file}` }))

function rawDiffs(git, specs, ranges) {
  return ranges.map(([verb, ...range]) => git([verb, "--raw", "--no-abbrev", "--no-renames", "--no-relative", ...(verb === "log" ? ["--format="] : []), "-z", ...range, "--", ...specs]))
}

// What this branch's own commits changed at `specs` and `onto` never had, as `rawChanges` names a change. `changes` is null when Git gave no answer, `cutOff` when it had no time to.
function ownChanges({ git, onto, specs }) {
  const answers = rawDiffs(git, specs, [["diff", `${onto}...HEAD`], ["log", `HEAD..${onto}`]])
  if (answers.some((answer) => answer.status !== 0)) return { changes: null, cutOff: answers.some((answer) => answer.timedOut) }
  const [own, met] = answers.map((answer) => new Set(rawChanges(answer.stdout).map(({ change }) => change)))
  return { changes: new Set([...own].filter((change) => !met.has(change))), cutOff: false }
}

// A save publishes what changed since this branch's last commit. This names the other files at `specs` that the branch's own commits left different from
// `onto`, so the answer can't read as if they were published too. `onto` may have their text in another version, or have taken it out, so the note claims neither.
function branchOnlyNote({ git, onto, defaultBranch, specs, saved, own }) {
  const [apart] = rawDiffs(git, specs, [["diff", onto, "HEAD"]])
  if (own === null || apart.status !== 0) return { branch_note: `Compare these paths with git diff ${REMOTE}/${defaultBranch}: this branch may have committed other changes there that this save left out. A Git command failed or was cut off while Desk looked for them.` }
  const files = rawChanges(apart.stdout).filter(({ file, change }) => own.has(change) && !saved.includes(file)).map(({ file }) => file)
  if (files.length === 0) return {}
  return { branch_note: `This save left out changes this branch had already committed with Git, in ${namesOf(files)}. ${defaultBranch} differs there: it may lack them, have them in another version or have taken them out. Compare with git diff ${REMOTE}/${defaultBranch} before you publish any of them.` }
}

const SHOWN_FILES = 10
const namesOf = (files) => files.length > SHOWN_FILES ? `${files.slice(0, SHOWN_FILES).join(", ")} and ${files.length - SHOWN_FILES} more` : files.join(", ")
const SHOWN = 400
const shown = (text) => {
  const readable = Buffer.from(text, "latin1").toString("utf8").trim()
  return readable.length > SHOWN ? `${readable.slice(0, SHOWN)}...` : readable
}

const argument = (value) => (/^[\w./:\\-]+$/u.test(value) ? value : commandArgument(value))

// Neither text is dropped, and the caller sees both.
function clashAnswer({ top, relPaths, full, remoteRef, branch, stoppedMove, clash: { file, target, known, lost, own, main, mine } }) {
  const inTop = argument(top)
  const named = argument(file)
  const what = lost ? `${file} here no longer has any of what ${branch} changed in it since this branch left. Desk can't tell whether you took that out or the file was put back to an older version`
    : own ? `${file} here has changes this branch committed that ${branch} doesn't all have. Desk can't tell whether they were never published or were undone there. This branch ${mine === main ? `moved ${JSON.stringify(shown(mine))}` : [mine && `added ${JSON.stringify(shown(mine))}`, main && `took out ${JSON.stringify(shown(main))}`].filter(Boolean).join(" and ")}`
    : main === "" && mine === ""
    ? `${branch} has a newer ${file} that Desk can't join with this save, which would have undone it`
    : `${branch} has a change to ${file} in the same place as yours, and this save would have undone it. There it says ${JSON.stringify(shown(main))}; here it says ${JSON.stringify(shown(mine))}`
  // No matching destination: restoring the old file would recreate a folder the staged move removed.
  if (stoppedMove && target === file) return stoppedMove(what)
  // Once this branch has the newer text, leaving it out is plainly this session's choice.
  const take = `Copy what you need from the file, run git -C ${inTop} checkout ${branch} -- ${named}, and`
  const wanted = [mine && `putting back only the text ${branch} should have`, main && "leaving out what should stay out"].filter(Boolean).join(" and ")
  const again = own && target === file
    ? `${take} save the whole file with desk_save (\`files\`), ${wanted}: it may hold a newer version of a line. The same edit made by hand and saved with \`paths\` is stopped again`
    : target === file && known
    ? `Copy what you need from the file, run git -C ${inTop} restore --source=HEAD --staged --worktree -- ${named} and then git -C ${inTop} merge ${branch}, and make the change again`
    : target === file ? `${take} make the change again with ${path.posix.basename(file) === SHELF_FILE ? "lesson_add" : "track_update"} or desk_save (\`files\`)`
    : `Read that version with git -C ${inTop} show ${argument(`${remoteRef}:${file}`)}, take what you need, and make the change again on a checkout that has it${own ? `, ${wanted}` : ""}`
  return {
    ...fail(relPaths, what, own ? "the change was committed on this branch with Git" : "another session changed the file after this branch last took in the default branch", `git -C ${inTop} diff HEAD ${remoteRef} -- ${named}`, `nothing was published. ${again}`),
    newer: { top, files: [file], remoteRef, again, own },
    clashed: relPaths[full.indexOf(target)],
  }
}

const pathspecs = (files) => files.map((file) => argument(literalPath(file))).join(" ")

// The commit is what lasts: a staged version is gone as soon as anything stages the file again, and a commit belongs to the branch that took it in.
const takeIn = ({ top, branch, files, below = false }) =>
  `run git -C ${argument(top)} restore --source=${branch} --staged --worktree -- ${pathspecs(files)} and then git -C ${argument(top)} commit -m ${argument(`Take in ${branch}`)} -- ${pathspecs(below ? files.map((file) => `${file}/`) : files)}`

function pushedAnswer({ top, relPaths, remoteRef, branch, files, unseen, ownOnly, underWay }) {
  const [it, them] = files.length === 1 ? ["the file", "it"] : ["these files", "them"]
  const inTop = argument(top)
  // This branch's last commit already has that version, so what is here has to be committed first or there would be nothing to commit.
  const keep = unseen.length > 0 && !underWay ? `run git -C ${inTop} add -A -- ${pathspecs(unseen)} and then git -C ${inTop} commit -m "Keep my version" -- ${pathspecs(unseen)}, then ` : ""
  const finish = underWay ? `A ${underWay} is under way here. Finish it first: stage what you resolved with git add and run git -C ${inTop} -c core.editor=true ${underWay} --continue, then copy` : "Copy"
  const again = `${finish} what you need from ${it}, ${keep}${takeIn({ top, branch, files })}, make your change again on top of ${them} and call desk_save again`
  const [what, cause, summary] = ownOnly
    ? [`${branch} has a version of ${namesOf(files)} that this branch no longer holds: only this branch's own save is newer`,
        "this branch was reset to before its save, or amended or rebased it away",
        `The default branch has this branch's own save of ${it}, which this branch no longer holds. Take ${them} in, then make your change again on top.`]
    : [`${branch} has a version of ${namesOf(files)} that this branch hasn't taken in, so this save could have undone somebody's change`,
        "another session, or a save from another branch in this folder, changed or removed it",
        `The default branch has a version of ${it} that this branch hasn't taken in. Take ${them} in, then make your change again on top.`]
  return {
    ...fail(relPaths, what, cause, `git -C ${argument(top)} diff ${remoteRef} -- ${pathspecs(files)}`, `nothing was published. ${again}`),
    newer: { top, files, remoteRef, again, summary },
  }
}

// `place` is a file on one side and a folder on the other, and `files` are what the default branch has there.
function placeAnswer({ top, relPaths, remoteRef, branch, place, files, wanted }) {
  const below = files[0] !== place
  const take = takeIn({ top, branch, files: [place], below })
  const again = below && lineOf(wanted, place) === undefined
    ? `Your ${place} is already gone from ${branch}, so ${take}, and leave ${place} out of \`paths\` when you save the rest`
    : `Move your ${below ? "file" : "folder"} ${place} to another name with mv, ${take}, and call desk_save again with the new name in place of ${place}, along with everything else you were saving`
  return {
    ...fail(relPaths, `${branch} has ${below ? `a folder named ${place}, with ${namesOf(files)} in it` : `a file named ${place}, where this save needs a folder`}, and this save would have removed it`,
      `another session used the name ${place} after this branch last took in the default branch`, `git -C ${argument(top)} ls-tree -r ${remoteRef} -- ${argument(place)}`, `nothing was published. ${again}`),
    newer: { top, files, remoteRef, again, summary: `The default branch uses the name ${place} for ${below ? "a folder" : "a file"}. Keep what is there.` },
  }
}

// The file `onto` has at a folder that one of `files` needs.
function fileInTheWay({ git, onto, files }) {
  const folders = new Set(files.flatMap((file) => file.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))))
  if (folders.size === 0) return undefined
  // Listing a folder and its child together can return neighboring files, not just the requested paths.
  return git(["ls-tree", "-z", "--full-tree", onto, "--", ...folders]).stdout.split("\0").map(detailsAndPath)
    .find(([meta, file]) => meta.split(" ")[1] === "blob" && folders.has(file))?.[1]
}

/**
 * Commits `relPaths` (staged in the checkout at `root`) with `message` on top of `defaultBranch` on the remote, and publishes
 * it there. Success returns `{ ok, stderr, published, commit, checkout?, checkout_note? }`, with the actual published target.
 * `expectedEntries`, when supplied, pins the caller's sorted `mode sha\tpath` capture across the handoff.
 * `staged`, when supplied, is what `stagedEntries` read for the caller: each of those changes must still be in the index.
 * A `track.md`, `log.md` or `LESSONS.md` that is newer on the default branch is published with both texts in it (`newer-text.js`), and
 * `merge_note` names it. With `asked`, `branch_note` names other files there that this branch's own commits left different.
 * `keepNewer` names the cards among `relPaths` that are not published over a version this checkout never held: one that differs from
 * HEAD's and that Desk didn't publish from here (`tool-commits.js`).
 * Other single-file writes and saves check the history of each path (`pushedMeanwhile`), including staged deletions.
 * `logs`, when supplied, publishes task logs without the index: `logs.build(commit)` gives the entries to put on top of each fetched commit (a map of
 * path to `{ mode, sha }`), or null, and `logs.takeIn(commit)` is told what was published before the checkout follows it.
 * `requireUnchanged` refuses when the default branch has changed any of the paths since `cardBase`, unless `carried(file, commit)` says that what is
 * published here already holds that commit's change to the file.
 * `movedFolders` names the source and destination of a move. Check both trees, including files added or deleted only on the remote.
 * `linkedBefore` holds the linked cards' original entries, including targets outside the moved folders.
 * `readback` is `unknown` only when a Git call was cut off, since it may have
 * landed. Never throws on a Git failure.
 */
export function publishCardCommit({ root, relPaths, message, defaultBranch, spawnGit, clock, keepLocal = false, requireUnchanged = false, carried = () => false, cardBase = "HEAD", expectedEntries, capturedEntries, staged = [], asked = null, keepNewer = [], movedFolders = null, linkedBefore = [], moveBranch, logs }) {
  const env = gitEnv()
  const probe = runner(spawnGit, root, env)
  const top = probe(["rev-parse", "--show-toplevel"]).stdout.trim()
  const prefix = probe(["rev-parse", "--show-prefix"]).stdout.replace(/\r?\n$/u, "")
  const gitDir = probe(["rev-parse", "--absolute-git-dir"]).stdout.trim()
  const full = relPaths.map((rel) => path.posix.join(prefix, rel.split(path.sep).join("/"), "."))
  // A requested path that is the repository root would let the build remove every file on the remote.
  const wide = relPaths.find((rel, i) => full[i] === "." || full[i] === "" || full[i].startsWith("../"))
  if (wide !== undefined) return fail(relPaths, `${JSON.stringify(wide)} is the repository root or outside it, not a card`, "a caller passed an empty, root or escaping path", `git -C ${root} status`, "nothing was published; name the card files to publish")
  // A failed read must stop here: an empty entry list would publish the removal of every path.
  const listed = logs ? { status: 0, stdout: "" } : probe(["ls-files", "-s", "-z", "--full-name", "--", ...relPaths.map(literalPath)])
  if (listed.status !== 0) return fail(relPaths, "Git could not read the staged entries", "git ls-files failed", `git -C ${root} ls-files -s -- ${relPaths.join(" ")}`, "the card is unchanged on disk; retry the write")
  let entries = new Map()
  for (const record of listed.stdout.split("\0").filter(Boolean)) {
    const [meta, file] = detailsAndPath(record)
    const [mode, sha, stage] = meta.split(" ")
    if (stage !== "0") return fail(relPaths, `${file} has a merge conflict in the index`, "an earlier merge left the file unresolved", `git -C ${root} status`, "resolve the conflict in the checkout, then retry the write")
    entries.set(file, { mode, sha })
  }
  // Each call builds in its own index file: two publishers sharing one name deleted each other's index mid-build.
  const indexFile = path.join(gitDir, `${PRIVATE_INDEX}-${process.pid}-${randomBytes(6).toString("hex")}`)
  const indexGit = runner(spawnGit, top, { ...env, GIT_INDEX_FILE: indexFile })
  const git = runner(spawnGit, top, env)
  const linesOf = (files) => [...files].map(([file, entry]) => `${entry.mode} ${entry.sha}\t${file}`).sort()
  let wanted = linesOf(entries)
  const stagedNow = (file) => entries.has(file) ? `${entries.get(file).mode} ${entries.get(file).sha}` : ""
  if ((expectedEntries && !same(wanted, expectedEntries)) || staged.some((change) => stagedNow(change.path) !== change.entry))
    return fail(relPaths, "the staged files changed before publication", "the index no longer matches the checked entries", `git -C ${root} diff --cached`, "nothing was published; preserve the staged edits and reconcile them before retrying")
  // A move can leave somebody else's edit in the checkout's index. Publish only what the move captured.
  if (capturedEntries) {
    entries = new Map(capturedEntries.map(({ path, mode, sha }) => [path, { mode, sha }]))
    wanted = linesOf(entries)
  }
  const savedLines = wanted
  // Pin the qualified paths once. Neither a rejected push nor an advancing checkout can authorize a newer overwrite.
  const baseline = requireUnchanged ? treeLines(spawnGit, top, cardBase, full) : null
  const joined = new Set()
  const over = new Map()
  const brought = new Map()
  const checkHistory = (file) => !NEWER_TEXT_FILE.test(file) || path.posix.basename(file) === SHELF_FILE
  const publishedFrom = (commit, made) => {
    // A folder move publishes its companions too; their next save must recognize that publication as its own.
    const files = [...new Set([...full, ...entries.keys()])].filter(checkHistory)
    if (!logs) rememberPublished({ gitDir, top, files, wanted, commit, made, branch: checkout.branch, merging, spawnGit })
  }
  const localCapture = () => ({ root: top, relPaths: full, entries: [...entries].map(([file, entry]) => ({ ...entry, path: file, stage: "0" })), wanted, message, spawnGit, keepLocal, moveBranch })
  const guarded = keepNewer.map((rel) => path.posix.join(prefix, rel))
  const guardedBase = guarded.length > 0 ? treeLines(spawnGit, top, "HEAD", guarded) : null
  const lastChange = (commit, file) => git(["--literal-pathspecs", "log", "-1", "--format=%H", commit, "--", file]).stdout.trim()
  // Read before the first fetch: a merge in this checkout while the save runs doesn't put the merged text into what is being saved.
  const checked = !worktreePublication() && !requireUnchanged && !movedFolders && !logs
    ? (asked ? staged.map((change) => change.path) : full).filter((file) => !guarded.includes(file) && checkHistory(file))
    : []
  const head = checked.length > 0 ? probe(["rev-parse", "--verify", "HEAD"]).stdout.trim() : ""
  const merging = checked.length > 0 ? mergingIn(gitDir) : []
  const headLines = checked.length > 0 ? treeLines(spawnGit, top, head, full) : []
  const checkout = { top, paths: full, branch: readCurrentBranch(spawnGit, top).branch }
  const remoteRef = `refs/remotes/${REMOTE}/${defaultBranch}`
  // A move removes the entire source tree. The staged paths alone cannot name everything it would delete.
  const linkedPaths = new Set(linkedBefore.map(line => detailsAndPath(line)[1]))
  const folders = movedFolders?.map(folder => path.posix.join(prefix, folder))
  folders?.push(...linkedPaths)
  // Only the source can be removed. A staged deletion can hide a still-occupied destination on disk.
  const beforeMove = folders && treeLines(spawnGit, top, cardBase, [folders[0]])
  if (beforeMove === null) return fail(relPaths, "the move is still staged", `git ls-tree failed while reading task cards at ${cardBase}`, `git -C ${root} status`, "nothing was published; compare the staged move with the default branch before retrying")
  const knownCards = folders && new Set([...beforeMove, ...linkedBefore, ...wanted])
  const stoppedMove = (what, removed) => {
    const branch = `${REMOTE}/${defaultBranch}`
    const again = removed
      ? `Keep the staged move. Run git -C ${argument(top)} show --stat ${removed} to see where the task went. Work from its current location on ${branch}; do not recreate a removed task`
      : `Keep the staged move here. In a clean worktree at ${branch}, compare both folders, reapply any local edits you still need and repeat the ${message.split(":")[0]} call there`
    return {
      ...fail(relPaths, what, "the move could undo a pushed file change", "compare both folders with commit.route_around.steps[0]", `the move was not published. ${again}`),
      newer: { top, files: folders, remoteRef, again, staged: true, summary: `The move is staged here, not published. ${what}.` },
    }
  }
  const movedHeadFailure = () => {
    if (!folders) return null
    const changed = git(["--literal-pathspecs", "diff", "--name-only", "--no-renames", "-z", cardBase, "HEAD", "--", ...folders])
    if (changed.status === 0 && changed.stdout === "") return null
    const file = changed.stdout.split("\0")[0]
    return stoppedMove(file ? `the checkout changed after the move began: ${file}` : "Git could not check whether the checkout changed after the move began")
  }
  const linkedMoveFailure = () => {
    if (!moveBranch) return null
    const changed = movedHeadFailure()
    if (changed) return changed
    return readCurrentBranch(spawnGit, top).branch === moveBranch ? null
      : fail(relPaths, `the checkout left ${moveBranch} during the move`, `HEAD no longer identifies the original branch ${moveBranch}`, `git -C ${argument(top)} status`, "nothing was published; keep the staged move and inspect both branches before continuing")
  }
  // The fetch lands in a ref only this call knows: fetching straight into the shared tracking ref fails when another publisher moves
  // that ref between the fetch's read of it and its update ("is at X but expected Y").
  const fetchedRef = `refs/desk/publish-fetch/${path.basename(indexFile)}`
  try {
    // Saves still waiting from earlier writes are settled first: closed when superseded, rebuilt when they conflict with main.
    const lane = worktreePublication()
    if (!lane) process.stderr.write(settlementDiagnostic(settleSaves({ root, env, spawnGit, clock })))
    const abandoned = []
    let branchOnly = {}
    for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt += 1) {
      const fetched = lane ? null : git(["fetch", "--quiet", "--no-tags", "--refmap=", REMOTE, `+refs/heads/${defaultBranch}:${fetchedRef}`], NETWORK_TIMEOUT_MS)
      if (rebaseDir(gitDir)) return { ok: false, stderr: REBASE_HELD, readback: "absent" }
      if (fetched && fetched.status !== 0) {
        return fail(relPaths, `Desk could not fetch ${REMOTE}/${defaultBranch}: ${fetched.stderr.split("\n")[0] || "git fetch failed"}`, "the remote is unreachable, refused this machine's credentials, or is not configured", `git -C ${root} fetch ${REMOTE} ${defaultBranch}`, "the card is still on disk and staged, so the next write publishes it too; retry once the remote answers", fetched.timedOut ? "unknown" : "absent")
      }
      const onto = lane?.head ?? git(["rev-parse", "--verify", "--quiet", `${fetchedRef}^{commit}`]).stdout.trim()
      if (!lane) git(["update-ref", remoteRef, onto])
      if (indexGit(["read-tree", onto]).status !== 0) return fail(relPaths, `Desk could not read ${REMOTE}/${defaultBranch} into a private index`, "git read-tree failed", `git -C ${root} log -1 ${remoteRef}`, "nothing was written; retry the write")
      const previous = treeLines(spawnGit, top, onto, full)
      if (previous === null) return fail(relPaths, "git ls-tree failed while reading the remote's captured paths", "git ls-tree did not return a readable tree for the fetched commit", `git -C ${root} status`, "nothing was published; retry the write")
      // The fetch can reveal a reader declared after the caller looked; an archive's answer names it.
      const readers = message.startsWith("task_archive: ") && !same(previous, wanted) ? { readers: protectedArchivePaths(git, onto, full, prefix).flatMap((item) => item.readers) } : {}
      const since = () => [...previous.filter((line) => !baseline.includes(line)), ...baseline.filter((line) => !previous.includes(line))]
      const changedThere = requireUnchanged && !same(previous, wanted) && baseline !== null ? since().map((line) => detailsAndPath(line)[1]).find((file) => !carried(file, onto)) : undefined
      if (changedThere !== undefined || (requireUnchanged && baseline === null && !same(previous, wanted)))
        return { ...fail(relPaths, "the changes remain staged", changedThere === undefined ? "Git returned no readable base tree" : `the remote files differ from the original checkout: ${changedThere}`, `git -C ${root} diff HEAD ${remoteRef}`, "preserve the staged files and check for differences before retrying"), changedThere, onto }
      if (folders) {
        const headFailure = movedHeadFailure()
        if (headFailure) return headFailure
        // A PR-bound checkout builds on its own branch and checks the remote in checkBeforePush.
        const changes = lane ? new Map() : movedChanges(git, folders, cardBase, onto, remoteRef, checkout.branch)
        if (changes === null) return stoppedMove("Git returned no history or comparison for the moved folders")
        const card = /\/(?:merged-)?task\.md$/u
        const missing = beforeMove.map(line => detailsAndPath(line)[1]).find(file => card.test(file) && changes.get(file) && !lineOf(previous, file))
        if (missing) return stoppedMove(`${changes.get(missing)} moved or removed ${missing} on ${REMOTE}/${defaultBranch}`, changes.get(missing))
        const changed = previous.find(line => (card.test(line) || linkedPaths.has(detailsAndPath(line)[1])) && !knownCards.has(line))
        if (changed) return movedCardConflict({ git, top, relPaths, remoteRef, changed, folders, entries })
        // A target can live outside both folders. Only a removal since this checkout took it in counts:
        // a card created (or recreated) on this branch can still be published.
        for (const file of linkedPaths) {
          if (!lineOf(previous, file) && changes.has(file)) return stoppedMove(`${file} was deleted or moved on the default branch`, changes.get(file))
        }
        // takeNewerText carries regular logs and track notes, but cannot join a deletion or a mode change.
        const files = [...changes.keys()].filter(name => {
          if (!NEWER_TEXT_FILE.test(name)) return true
          const was = lineOf(beforeMove, name)
          return !lineOf(previous, name)?.startsWith("100644 ") || (was && !was.startsWith("100644 "))
        })
        if (files.length) return stoppedMove(`${REMOTE}/${defaultBranch} changed ${namesOf(files)} since this branch took it in`)
      }
      if (guarded.length > 0) {
        if (guardedBase === null) return fail(relPaths, "Git returned no readable entries for the cards in HEAD", "git ls-tree failed or timed out", `git -C ${root} status`, "nothing was published; preserve the staged files and retry the check")
        const known = readToolCommits(top)
        const newer = guarded.filter((file) => {
          const now = lineOf(previous, file)
          return now !== lineOf(guardedBase, file) && now !== lineOf(wanted, file) && !known.has(lastChange(onto, file))
        })
        if (rebaseDir(gitDir)) return { ok: false, stderr: REBASE_HELD, readback: "absent" }
        if (newer.length > 0) {
          const again = `Copy what you need from the file, run git -C ${top} restore --source=HEAD --staged --worktree -- ${newer.join(" ")} and then git -C ${top} merge ${REMOTE}/${defaultBranch}, and make the change again`
          return {
            ...fail(relPaths, `${REMOTE}/${defaultBranch} has a change to ${newer.join(", ")} that this branch doesn't, and this save would have undone it`,
              "another session changed the card after this branch last took in the default branch", `git -C ${top} diff HEAD ${remoteRef} -- ${newer.join(" ")}`, `nothing was published. ${again}`),
            newer: { top, files: newer, remoteRef, again },
          }
        }
      }
      // Only the lesson writer can join two shelves by topic. A manual save, deletion or replacement still needs the history check.
      const others = asked ? checked : checked.filter((file) => {
        if (path.posix.basename(file) !== SHELF_FILE) return true
        return !/^100(?:644|755) /u.test(lineOf(previous, file)) || !/^100(?:644|755)$/u.test(entries.get(file)?.mode)
      })
      if (others.length > 0) {
        const branch = `${REMOTE}/${defaultBranch}`
        const found = pushedMeanwhile({ git, spawnGit, top, gitDir, head, merging, branch: checkout.branch, held: headLines, onto, previous, wanted: savedLines, before: asked?.before ?? [], files: others, full })
        if (found === null) return fail(relPaths, `Git gave no history of these files to compare with ${branch}`, "a Git call failed or was cut off", `git -C ${root} diff ${remoteRef}`, "nothing was published; retry the write")
        const { files, unseen, ownOnly } = found
        const underWay = files.length > 0 && gitUnderWay(gitDir)
        if (underWay) return pushedAnswer({ top, relPaths, remoteRef, branch, files, unseen, ownOnly, underWay })
        const place = full.find((name) => files.some((file) => file.startsWith(`${name}/`)))
        if (place !== undefined) return placeAnswer({ top, relPaths, remoteRef, branch, place, files: files.filter((file) => file.startsWith(`${place}/`)), wanted: savedLines })
        const inTheWay = fileInTheWay({ git, onto, files })
        if (inTheWay !== undefined) return placeAnswer({ top, relPaths, remoteRef, branch, place: inTheWay, files: [inTheWay], wanted: savedLines })
        if (files.length > 0) return pushedAnswer({ top, relPaths, remoteRef, branch, files, unseen, ownOnly })
      }
      // A bound worktree's pull request and an unchanged-only save have already checked the paths against the default branch.
      if (logs) {
        entries = logs.build(onto)
        if (entries === null) return fail(relPaths, `git ls-tree gave no list of the logs on ${REMOTE}/${defaultBranch}, so the waiting entries stay unpublished`, "a Git call failed or was cut off while Desk read the fetched commit", `git -C ${root} log -1 ${remoteRef}`, "the entries are still in the files; retry the write")
        wanted = linesOf(entries)
      } else if (!lane && !requireUnchanged) {
        // `relPaths` are then only the files that change here. A log or track note that only the default branch has goes along when its folder is saved or moved.
        let found = []
        const own = asked && ownChanges({ git: probe, onto, specs: asked.listing })
        if (asked) {
          const missing = probe(["diff", "--cached", "--no-relative", "--no-renames", "--diff-filter=D", "--name-only", "-z", onto, "--", ...asked.specs])
          if (missing.status !== 0) return fail(relPaths, `git diff gave no comparison of the saved folders with ${REMOTE}/${defaultBranch}`, "a Git call failed or was cut off while Desk compared them", `git -C ${root} diff --cached ${remoteRef}`, "nothing was published; retry the write")
          found = missing.stdout.split("\0").filter((file) => NEWER_TEXT_FILE.test(file) && !full.includes(file) && full.some((name) => name.startsWith(`${path.posix.dirname(file)}/`)))
          if (found.length > 0 && own.cutOff) return fail(relPaths, `${found[0]} is on ${REMOTE}/${defaultBranch} and not here, and Desk had no time to see whether this branch took it out`, "a Git call was cut off", `git -C ${root} log HEAD -- ${found[0]}`, "nothing was published; retry the write")
          // One this branch took out in a commit that the default branch never took in stays as it is here and there, and `branch_note` names it.
          found = found.filter((file) => !own.changes?.has(`${"0".repeat(onto.length)} ${file}`))
          full.push(...found)
        }
        const folders = asked?.folders.map((folder) => path.posix.join(prefix, folder, "."))
        const taken = takeNewerText({ top, gitDir, entries, full, folders, found, onto, spawnGit, manualSave: Boolean(asked) })
        if (taken.failed) return fail(relPaths, taken.failed, "another session or Git process was using the same files", `git -C ${root} status`, "nothing was published; retry the write")
        if (taken.clash) return clashAnswer({ top, relPaths, full, remoteRef, branch: `${REMOTE}/${defaultBranch}`, clash: taken.clash, stoppedMove: movedFolders && stoppedMove })
        entries = taken.entries
        if (asked) {
          full.push(...[...entries.keys()].filter((file) => !full.includes(file)))
          branchOnly = branchOnlyNote({ git: probe, onto, defaultBranch, specs: asked.listing, saved: full, own: own.changes })
        }
        wanted = linesOf(entries)
        for (const file of taken.joined) joined.add(file)
        for (const change of taken.over) over.set(change.file, change)
        for (const log of taken.brought) if (!brought.has(log.file)) brought.set(log.file, log)
      }
      const headFailure = movedHeadFailure()
      if (headFailure) return headFailure
      // One index update for every path, so a big folder costs one Git call, not one per file.
      const input = [...new Set([...full, ...previous.map((line) => detailsAndPath(line)[1]), ...entries.keys()])].map((file) =>
        entries.has(file) ? `${entries.get(file).mode} ${entries.get(file).sha}\t${file}\0` : `0 ${"0".repeat(onto.length)}\t${file}\0`).join("")
      if (indexGit(["update-index", "-z", "--index-info"], GIT_TIMEOUT_MS, input).status !== 0)
        return fail(relPaths, `Desk could not stage the captured paths for ${defaultBranch}`, "git update-index failed", `git -C ${root} status`, "nothing was written; retry the write")
      const tree = indexGit(["write-tree", "--missing-ok"]).stdout.trim()
      if (tree === "") return fail(relPaths, "Desk could not write the tree", "git write-tree failed", `git -C ${root} status`, "nothing was written; retry the write")
      const built = treeLines(spawnGit, top, tree, full)
      if (built === null) return fail(relPaths, "Git returned no readable entries for the new tree", "git ls-tree failed or timed out", `git -C ${root} status`, "nothing was published; preserve the staged files and retry the check")
      if (!same(built, wanted))
        return fail(relPaths, "the built tree differs from the captured files", "Git did not build the requested paths", `git -C ${root} status`, "nothing was published; preserve the staged files and retry the write")
      // The commit may change only what was asked for: a change anywhere else means the private index was lost or clobbered.
      const changed = git(["diff-tree", "-r", "--name-only", "--no-renames", "-z", onto, tree])
      if (changed.status !== 0) return fail(relPaths, "git diff-tree failed while comparing the built tree with the remote's", "git diff-tree did not return a readable list of changed paths for the fetched commit and the built tree", `git -C ${root} diff-tree -r ${onto} ${tree}`, "nothing was published; retry the write")
      const stray = changed.stdout.split("\0").filter(Boolean).filter((file) => !full.some((card) => file === card || file.startsWith(`${card}/`)))
      const taken = asked && stray.find((file) => [...entries.keys()].some((name) => name.startsWith(`${file}/`)))
      if (taken) return placeAnswer({ top, relPaths, remoteRef, branch: `${REMOTE}/${defaultBranch}`, place: taken, files: [taken], wanted })
      if (stray.length > 0) return fail(relPaths, `the built tree would also change ${stray.length} path(s) outside the card, such as ${stray[0]}`, "the private index lost the remote's files while it was being built", `git -C ${root} diff-tree -r ${onto} ${tree}`, "nothing was published; the card stays staged, so retry the write")
      if (tree === git(["rev-parse", `${onto}^{tree}`]).stdout.trim()) {
        if (lane) return { ok: true, stderr: "", commit: onto, ...readers }
        for (const url of abandoned) closeSaved({ spawnGit, root, env, url, comment: abandonedComment({ target: onto, branch: defaultBranch }) })
        if (logs) logs.takeIn(onto)
        else rememberVersion({ top, files: [...entries.keys()].filter((file) => NEWER_TEXT_FILE.test(file)), commit: onto, spawnGit })
        const answer = publishedAnswer(git, onto, localCapture())
        publishedFrom(onto, [])
        return { ...answer, ...readers, ...joinedAnswer({ joined, brought, over }, defaultBranch), ...branchOnly }
      }
      const commit = git(["commit-tree", tree, "-p", onto, "-m", message]).stdout.trim()
      if (rebaseDir(gitDir)) return { ok: false, stderr: REBASE_HELD, readback: "absent" }
      if (commit === "") return fail(relPaths, "Desk could not create the commit", "git commit-tree failed (check user.name and user.email)", `git -C ${root} config user.email`, "nothing was published; retry the write")
      if (lane?.prepareOnly) return { ok: true, stderr: "", commit, published: false }
      if (lane) return linkedMoveFailure() ?? { ...lane.publish(top, commit, folders), ...readers }
      let policy
      try {
        policy = publicationPolicy(git, onto)
      } catch (error) {
        return fail(relPaths, error.message, "the repository's publication policy cannot be read", `git -C ${root} show ${onto}:.desk/publication.json`, "nothing was published; repair the policy through a pull request")
      }
      if (checked.length > 0) rememberSent({ gitDir, files: checked, wanted, onto, commit, head, branch: checkout.branch, merging })
      const stopped = linkedMoveFailure()
      if (stopped) return stopped
      if (rebaseDir(gitDir)) return { ok: false, stderr: REBASE_HELD, readback: "absent" }
      let target
      let publication
      if (policy !== null) {
        try {
          const published = publishPullRequest({ git, spawnGit, root: top, upstream: { remote: REMOTE, merge: `refs/heads/${defaultBranch}`, tracking: remoteRef }, head: commit, onto, policy, clock, track: savesFor({ root, env, now: Date.now }) })
          target = published.head
          publication = published.receipt
        } catch (error) {
          // A PR whose base moved during checks is rebuilt on the newest default branch and closed once its replacement lands.
          if (error.requalify === true && attempt < PUSH_ATTEMPTS) {
            abandoned.push(error.publication.url)
            continue
          }
          // A PR that conflicts or fell behind stays recorded; the next write or the sync worker rebuilds it or closes it as superseded.
          // A call cut off after GitHub merged the pull request still published the card.
          target = landedOn(git, commit, defaultBranch, fetchedRef)
          if (target === null) {
            // The generic publisher's retry instructions could replay this write. Keep its diagnosis only.
            const cause = error.message.split(". Fix:")[0].replace(/^.*?: /u, "").replaceAll("Run it again: ", "").split(";")[0]
            const look = `gh pr list --head desk/publish/${commit} --state all`
            const saved = rememberCheckout({ root, env, publication: error.publication, checkout })
            const recovery = saved
              ? `After the pull request merges, run ${publicationRecovery(root)} --recover-publication ${commit}`
              : "Desk has no recovery record. Check the publication branch before deciding how to proceed."
            return {
              ok: false, readback: "unknown", publication: commit, recoverable: saved,
              stderr: `Desk could not verify publication of ${relPaths.join(", ")}. Probable cause: ${cause}. Look further: ${look}. Keep working: preserve the staged files and do not repeat the write. ${recovery}`,
            }
          }
        }
      } else {
        // The candidate's parent is exactly onto. Require that parent even for a fast-forward:
        // otherwise a rewind during the push would put the discarded commits straight back.
        const lease = folders ? [`--force-with-lease=refs/heads/${defaultBranch}:${onto}`] : []
        const pushed = git(["push", "--quiet", ...lease, REMOTE, `${commit}:refs/heads/${defaultBranch}`], NETWORK_TIMEOUT_MS)
        const landed = pushed.timedOut || (linkedPaths.size && pushed.status !== 0 && REJECTED.test(pushed.stderr)) ? landedOn(git, commit, defaultBranch, fetchedRef) : null
        if (landed !== null) target = landed
        else if (pushed.status !== 0) {
          if (!pushed.timedOut && REJECTED.test(pushed.stderr)) continue
          if (pushed.timedOut) return fail(relPaths, `the push to ${defaultBranch} is unconfirmed`, "the push was cut off", `git -C ${root} ls-remote ${REMOTE} refs/heads/${defaultBranch}`, "preserve the staged files and check the remote before retrying", "unknown")
          return fail(relPaths, `the remote refused the push to ${defaultBranch}`, "the remote rejected the commit", `git -C ${root} push ${REMOTE} HEAD:refs/heads/${defaultBranch}`, "the card is still staged, so the next write retries the publication")
        } else target = commit
      }
      for (const url of abandoned) closeSaved({ spawnGit, root, env, url, comment: abandonedComment({ target, branch: defaultBranch, publication }) })
      git(["update-ref", remoteRef, target])
      logs?.takeIn(target)
      const answer = publishedAnswer(git, target, localCapture(), commit)
      publishedFrom(target, [commit, publication?.merge])
      // The branch may stay behind what it just published, so the next save from here must know that version as its own.
      const own = logs ? [] : [...new Set([...guarded, ...[...entries.keys()].filter((file) => NEWER_TEXT_FILE.test(file))])]
      const landed = own.length > 0 ? treeLines(spawnGit, top, target, own) : []
      for (const file of own.filter((name) => lineOf(landed, name) === lineOf(wanted, name))) {
        if (NEWER_TEXT_FILE.test(file)) rememberVersion({ top, files: [file], commit: target, spawnGit })
        else recordToolCommit(top, process.env, lastChange(target, file))
      }
      return { ...answer, ...readers, ...joinedAnswer({ joined, brought, over }, defaultBranch), ...branchOnly }
    }
    return fail(relPaths, `the remote kept rejecting the push to ${defaultBranch} after ${PUSH_ATTEMPTS} tries`, "other writers pushed to the default branch at the same time, or a hook declined the commit", `git -C ${root} fetch ${REMOTE} ${defaultBranch}`, "the card is still staged; retry the write")
  } finally {
    if (!logs) saveEnded(top, entries.keys())
    git(["update-ref", "-d", fetchedRef])
    rmSync(indexFile, { force: true })
  }
}

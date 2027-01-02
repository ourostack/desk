// Finishing a commit Desk could not finish, by hand, without guessing (R2, R3, 0972 on #625). A route never commits whatever is
// on disk now: it carries what the call meant to commit, captured before Desk dispatched it (the index entries at exactly those
// paths, with their modes, so a symlink stays a symlink), the HEAD it was made on and its message. This module reads where
// that change stands and, only when asked and only when every check passes, commits exactly it once.
//
// What it reads, in order, all without changing anything:
//   - no merge, cherry-pick, revert or rebase is in progress (git commit has its own rules for those; a finish never applies them);
//   - the checkout is still on the branch the call committed on (the tool's branch refusal, checked again);
//   - HEAD already holds exactly the captured entries at those paths: `committed`, so there is nothing left but to publish;
//   - HEAD moved: Desk's own read-back. A commit of this call's that landed but is not what HEAD holds now is `held`
//     (it happened, it is not in effect, and only a person can say what is right); anything it cannot attribute is `unknown`;
//     another session's commit to these same paths since is `held`, unless it only added Desk's own entries to a log (`log-growth.js`);
//   - the shared index holds exactly the captured entries at those paths. Anything else there (another session's staged
//     selection, or a later edit staged over this one) is `held`: the index is someone's, and nothing here resets it;
//   - for a task archive, neither folder has an unstaged edit. Check again after the hooks, before moving the branch.
// When all of that passes the answer is `ready`.
//
// With --check-archive, ready instead means task_archive can recheck an unstaged move. The check never commits.
//
// With `commit: true` and a `ready` answer it builds a private temporary index (the HEAD it read plus exactly the captured
// entries, with every leaf HEAD holds under a captured folder that the capture does not keep removed), checks the whole tree
// it built against the capture, reads the branch and HEAD again, and makes the commit the way git commit does, with every step Git's own: the
// pre-commit, prepare-commit-msg and commit-msg hooks through `git hook run` on that private index (so the repository's
// own hooks still have their say; a hook that changes what would be committed is held), the message cleaned by
// `git stripspace`, the commit object by `git commit-tree` on the qualified HEAD (signed when commit.gpgSign says so). The one
// dispatch that moves anything is `git update-ref` of the branch from exactly the qualified HEAD, a compare-and-swap: a
// branch another writer moved after the read is refused and their commit stands, never undone (git commit itself would take
// whatever HEAD is when it starts as the parent). Then post-commit runs, and HEAD is read again: the commit, the hook's
// outcome and where HEAD is afterwards are reported apart, and only all three as wanted is `finished`. The shared index and the
// working tree are never written. Each hook, commit-tree and the branch update get their own 600 s bound (not one total), since
// a slow hook is what left the commit unfinished; every read keeps 10 s. A hook before the commit cut off at its bound is
// `unknown` with the branch unmoved; a commit-tree that fails is `held`; a branch update cut off is `unknown`, naming the
// commit; a post-commit hook that fails, is cut off or moves HEAD is `unknown`, naming the commit. Only a proven refusal after
// an unrelated branch advance can start a new qualification. An uncertain result is never retried.

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { entryOnDisk, indexEntries, literalPath, QUALIFY_AGAIN, readBackCommit, unwatched, withoutChatIds } from "./git-stage.js"
import { grownLogs } from "./log-growth.js"
import { isLogPlace } from "../desk/record-place.js"
import { recordToolCommit } from "./tool-commits.js"
import { TOOL_COMMIT_ENV } from "../desk/card-commit-guard.js"
import { commitCaptured, detailsAndPath, git, headOf, held, operationAnswer, readCurrentBranch, same, treeLines } from "./cas-commit.js"
import { archiveCaptureRecord, readCaptureRecord, removeCaptureRecord } from "./capture-record.js"
import { shellQuote } from "./shell-quote.js"
import { resolveDeskStateDir } from "../runtime/last-start.js"
import { defineExitCodes, BASE_EXIT_CODES } from "../lib/ouro-ui/registry/ouro/ax/exit-codes.ts"
import { defineCli, defineCommand } from "../lib/ouro-ui/registry/ouro/ax/ax-command.ts"
import { runCli } from "../lib/ouro-ui/registry/ouro/ax/cli.ts"
import { changedNames } from "./read-only-git.js"

/**
 * Where a captured change stands, and with `commit: true` the one commit that finishes it. `root` is the folder the paths are
 * relative to (any folder inside the checkout), `paths` exactly the paths the call committed, `expected` the captured entries
 * there as sorted `mode sha\tpath` lines (a path with no line is meant to be absent), `before` the HEAD the call read before
 * it dispatched (`""` for unborn), `branch` the branch it committed on. Returns `{ state, reason, ... }`, `state` one of
 * `committed`, `ready`, `finished` (this call made the commit), `held` or `unknown`. With `asOnDisk` a file that is not on disk as it was captured, or was put on Git's ignore list since, is `held`. Never throws on a Git failure.
 */
export function finishCommit({ root, paths, expected, before, branch, message, commit = false, checkArchive = false, recorded = false, asOnDisk = false, whole = { paths, expected }, wrote = [], checkCard, spawnGit = spawnSync, env = process.env }) {
  if (env[TOOL_COMMIT_ENV]) return held("the card guard's own override is set in this environment; this check runs only without it, so the card guard keeps its say")
  if (checkArchive && commit) return held("The archive check only reads. Follow the task_archive step if the check reports ready.")
  if (!Array.isArray(paths) || paths.length === 0 || !Array.isArray(expected) || typeof before !== "string" || !branch || !message)
    return held("the route does not carry the captured change (paths, entries, HEAD, branch and message), so nothing can be checked")
  const grown = checkArchive ? [] : grownLogs({ root, expected, before }, spawnGit)
  if (grown === null) return { state: "unknown", reason: "A Git command failed or ran out of time while Desk read the logs at these paths, so this check committed nothing. Keep the files and repeat the check." }
  // A log that only gained Desk's own entries since is finished as it is staged now, on top of the version HEAD has.
  const landing = new Map(grown.filter((log) => log.head !== undefined).map((log) => [log.file, log]))
  const wanted = expected.map((line) => landing.get(detailsAndPath(line)[1])?.staged ?? line).sort()
  // The worker may be finishing only the files still waiting, without the log that already landed.
  const checkWorktree = message.startsWith("task_archive: ") && archiveFolders(whole.paths) &&
    whole.expected.some(line => detailsAndPath(line)[1].startsWith(`${whole.paths[1]}/`))
    ? () => archiveEdits({ root, branch, ...whole, spawnGit, env }) : checkCard
  const capture = { root, paths, wanted, landing, before, branch, message, spawnGit, checkArchive, asOnDisk, wrote, checkWorktree }
  let checked = qualify(capture, before)
  if (!commit || checked.state !== "ready") return checked
  // Keep the original capture for every read-back, including the shared index check. Only the private index gets a new parent.
  for (let again = 0; ; again++) {
    const { head } = checked
    const answer = commitCaptured({ ...capture, head, env: { ...withoutChatIds(env), ...(recorded ? { [TOOL_COMMIT_ENV]: "1" } : {}) }, toolCommit: recorded })
    if (recorded && answer.state === "finished") recordToolCommit(root, env, answer.commit)
    if (answer.state !== "held" || !answer.moved || again === QUALIFY_AGAIN) return answer
    checked = qualify(capture, head)
    if (checked.state !== "ready") return checked
    if (checked.head === head) return answer
  }
}

const committed = head => ({ state: "committed", reason: "HEAD holds exactly the captured change at these paths", head })

function archiveFolders([source, destination]) {
  const split = source.lastIndexOf("/")
  return split >= 1 && destination === `${source.slice(0, split)}/_archive${source.slice(split)}`
}

// Only the exact bytes Desk moved are covered, whether the ignore rule still matches or not.
function sameEvidence(absolute, hash) {
  const stat = entryOnDisk(absolute)
  const bytes = stat?.isSymbolicLink() ? readlinkSync(absolute).split(path.sep).join("/") : stat?.isFile() && readFileSync(absolute)
  return bytes && createHash("sha256").update(bytes).digest("hex") === hash
}

// Let Git check type, executable mode, link targets and clean filters without the shared index's assume-unchanged/skip-worktree bits.
function checkHidden(root, lines, spawnGit) {
  const dir = mkdtempSync(path.join(tmpdir(), "desk-archive-check-"))
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") }
    const options = ["-c", "core.sparseCheckout=false", "-c", "core.ignoreStat=false"]
    const seed = git(spawnGit, root, [...options, "update-index", "-z", "--index-info"], { env, input: `${lines.join("\0")}\0` })
    if (!seed.ok) return seed
    return changedNames(["diff", "--name-only", "-z", "--"], (args, readEnv) => git(spawnGit, root, [...options, ...args], { env: { ...readEnv, GIT_INDEX_FILE: env.GIT_INDEX_FILE } }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// A recreated source file is untracked, not a diff against the staged deletion. Ignored evidence moves with the task outside Git.
function archiveEdits({ root, branch, paths: [source, destination], expected, spawnGit, env }) {
  const stop = (file, change, command) => held(`Desk did not finish the archive: ${JSON.stringify(file)} ${change}. Keep both folders. Inspect the file with: git -C ${shellQuote(root)} --no-optional-locks --literal-pathspecs ${command} -- ${shellQuote(file)}`)
  const unknown = why => ({ state: "unknown", reason: `Git stopped while checking the task folders for later edits (${why}). Desk committed nothing. Keep both folders and repeat the read without --commit.` })
  const disk = git(spawnGit, root, ["--no-optional-locks", "--literal-pathspecs", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored", "--", source, destination])
  if (!disk.ok) return unknown(disk.stderr)
  // A matching log can land between the archive's record and the commit attempt, so their parent commits can differ.
  const move = archiveCaptureRecord({ root, source, destination, stateDir: resolveDeskStateDir({ env }),
    usable: record => !record.settled && record.branch === branch && same(record.expected, expected) })
  const ignored = new Map(Object.entries(move?.ignored ?? {}).map(([name, hash]) => [`${destination}/${name}`, hash]))
  for (const row of disk.stdout.split("\0")) {
    if (!row || row[1] === " ") continue
    const file = row.slice(3)
    if (ignored.has(file)) {
      if (!sameEvidence(path.join(root, file), ignored.get(file))) return stop(file, "changed", "status --ignored --untracked-files=all")
      ignored.delete(file)
      continue
    }
    if (row[1] === "!" && file.startsWith(`${destination}/`)) continue
    const change = file.startsWith(`${source}/`) ? "is back in the old folder" : row[1] === "?" ? "is new" : row[1] === "D" ? "was deleted" : "changed"
    return stop(file, change, "status --ignored --untracked-files=all")
  }
  if (ignored.size) return stop(ignored.keys().next().value, "is missing", "status --ignored --untracked-files=all")
  const fileOf = line => detailsAndPath(line)[1]
  const flags = unwatched(root, expected.map(fileOf), [literalPath(destination)], spawnGit)
  if (!flags) return unknown("git ls-files failed")
  if (flags.size) {
    const hidden = checkHidden(root, expected.filter(line => flags.has(fileOf(line))), spawnGit)
    if (!hidden.ok) return unknown(hidden.stderr)
    if (hidden.stdout) return stop(hidden.stdout.split("\0")[0], "no longer matches the archive and Git hides its changes", "ls-files -v")
  }
}

// The file that holds an archived card's text: task.md, or the one a linked card names. Null when there is none to read.
function cardFile(root, destination) {
  try {
    const folder = realpathSync(path.join(root, destination))
    return `${destination}/${path.relative(folder, realpathSync(path.join(folder, "task.md"))).split(path.sep).join("/")}`
  } catch { return null }
}

// Validate the whole move before accepting even an exact match: a capture of the log alone can match HEAD.
function checkArchiveRetry({ root, paths, wanted, before, spawnGit, wrote }, head, now) {
  const [source, destination, ...others] = paths
  const log = `${destination}/log.md`
  const saved = wanted.find(line => line.endsWith(`\t${log}`))
  const split = source.lastIndexOf("/")
  const track = others.find(file => file === `${source.slice(0, split)}/track.md`)
  if (!before || !head || !archiveFolders(paths) || !wanted.some(line => line.endsWith(`\t${destination}/task.md`)))
    return held("The capture does not identify a task to move. Keep the files and inspect the archive.")
  const failure = {}
  const original = treeLines(spawnGit, root, before, paths, failure)
  if (original === null) return { state: "unknown", reason: `Keep the files and repeat the check. Git did not return the original entries: ${failure.stderr}` }
  const onTrack = line => track !== undefined && line.endsWith(`\t${track}`)
  // Any other path is a file whose links the archive rewrote. task_archive checks each one and leaves it alone if another writer changed it.
  const folders = lines => lines.filter(line => [source, destination].some(folder => line.includes(`\t${folder}/`)))
  const trackOf = lines => lines.filter(onTrack)
  // The archive may have started after another commit saved the matching log.
  const was = folders(original).filter(line => line !== saved)
  const moved = was.map(line => line.replace(`\t${source}/`, () => `\t${destination}/`)).sort()
  // The archive can rewrite the card and other Markdown it moves. Only Desk's record of doing so excuses different content.
  const pathOf = line => line.slice(line.indexOf("\t") + 1)
  const pathsOf = lines => lines.map(pathOf).sort()
  const own = new Set(wrote.map(pathOf))
  const shape = lines => lines.map(line => own.has(pathOf(line)) ? line.replace(/ [0-9a-f]+\t/u, "\t") : line).sort()
  if (!was.every(line => line.includes(`\t${source}/`)) || !same(shape(moved), shape(folders(wanted))) ||
      (track !== undefined && (trackOf(original).length !== 1 || trackOf(wanted).length !== 1)))
    return held("The captured move differs from the original files. Keep the files and inspect the archive.")
  if (same(now, wanted)) return committed(head)
  // The retry leaves out a linked file or track card that another writer changed, and its reply names it. The move itself is still finished.
  if (same(folders(now), folders(wanted)))
    return { ...committed(head), reason: "HEAD holds the whole archive move. Check links.not_rewritten in task_archive's reply for files it left out." }
  // Only what these two folders hold now matters: other sessions' commits and merges land all the time (#3790), and task_archive rechecks both.
  const withLog = saved ? [...was, saved].sort() : was
  const nowFolders = folders(now)
  // Desk's background commit can land the move while a retry is still rewriting the card. task_archive then commits just that card.
  const card = cardFile(root, destination)
  const lateCard = same(pathsOf(nowFolders), pathsOf(folders(wanted))) &&
    nowFolders.every(line => wanted.includes(line) || (pathOf(line) === card && (wrote.includes(line) || moved.includes(line))))
  if (!lateCard && !same(nowFolders, was) && !same(nowFolders, withLog)) return held("Something other than the matching log changed in the task's folders. Keep the files and inspect the new commits.")
  // task_archive works the link update out again from HEAD, so the card may hold what it held before or exactly that update, never another edit.
  if (!same(trackOf(now), trackOf(original)) && !same(trackOf(now), trackOf(wanted))) return held(`Another commit changed ${track}. Keep the files and inspect the new commits.`)
  const ancestor = git(spawnGit, root, ["merge-base", "--is-ancestor", before, head])
  if (!ancestor.cut && ancestor.status === 1) return held(`The branch no longer descends from ${before}. Keep the files and inspect its history.`)
  if (!ancestor.ok || ancestor.cut) return { state: "unknown", reason: `Keep the files and repeat the check. Git could not check the branch history: ${ancestor.stderr}` }
  const index = indexEntries(root, paths, spawnGit)
  if (index === null) return { state: "unknown", reason: "Keep the files and repeat the check. Git could not read the index at these paths." }
  const staged = index.map(entry => `${entry.mode} ${entry.sha}\t${entry.path}`).sort()
  // An earlier run can have staged the whole move before a retry rewrote a file in it. task_archive replaces only entries Desk recorded writing.
  const stagedMove = same(pathsOf(folders(staged)), pathsOf(folders(wanted))) && folders(staged).every(line => wanted.includes(line) || wrote.includes(line))
  if (index.some(entry => entry.stage !== "0") || (!same(trackOf(staged), trackOf(now)) && !(stagedMove && same(trackOf(staged), trackOf(wanted)))) ||
      (!stagedMove && !same(folders(staged), nowFolders) && !same(folders(staged), withLog))) return held("The archive paths have staged changes. Keep them and inspect the index.")
  if (lateCard) return { state: "ready", reason: "HEAD holds the move with an earlier version of the card. Run task_archive to commit the version it wrote last.", head }
  if (stagedMove) return { state: "ready", reason: "Only this archive's own move is staged. Run task_archive to check the move and finish it.", head }
  return { state: "ready", reason: "Nothing beyond a matching archived log is staged or committed. Run task_archive to check the move and finish it.", head }
}

function qualify(capture, parent) {
  const { root, paths, wanted, landing, before, branch, message, spawnGit, checkArchive, asOnDisk } = capture
  const operation = operationAnswer(spawnGit, root)
  if (operation) return operation
  const onBranch = readCurrentBranch(spawnGit, root)
  if (onBranch.state === "unreadable") return { state: "unknown", reason: `git symbolic-ref could not read HEAD: ${onBranch.stderr}` }
  if (onBranch.state === "detached") return held("the checkout is not on a branch now")
  if (onBranch.branch !== branch) return held(`the checkout is on ${onBranch.branch} now, not ${branch}, where the change was made`)
  const head = headOf(spawnGit, root, branch)
  if (head === null) return { state: "unknown", reason: "Git could not read HEAD" }
  const now = head === "" ? [] : treeLines(spawnGit, root, head, paths)
  if (now === null) return { state: "unknown", reason: "Git could not read HEAD's entries at these paths" }
  if (checkArchive) return checkArchiveRetry(capture, head, now)
  if (same(now, wanted)) return committed(head)
  if (head !== before) {
    const back = readBackCommit(root, paths, message, before, wanted, spawnGit)
    if (back.landed) return held("the change was committed, but HEAD no longer holds it there; only a person can say what these paths should hold now", { landed: back.landed })
    // The check below then holds a file that somebody else's commit changed, except a log in `landing`: HEAD's version of it was read and is safe to add to.
    if (back.readback === "unknown" && !(back.others && landing.size > 0)) return { state: "unknown", reason: "HEAD moved and Git cannot say whether this change is among the new commits" }
    const was = before === "" ? [] : treeLines(spawnGit, root, before, paths)
    if (was === null) return { state: "unknown", reason: "Git could not read the earlier HEAD's entries at these paths" }
    // The logs in `landing` must be HEAD's as they were read. One that was new then has a line only in HEAD.
    // The worker commits an entry's place file with it, exactly as captured, so that one is no other commit's change.
    const placed = new Set(now.filter((line) => wanted.includes(line)).map((line) => detailsAndPath(line)[1]).filter(isLogPlace))
    const others = (lines) => lines.filter((line) => !landing.has(detailsAndPath(line)[1]) && !placed.has(detailsAndPath(line)[1]))
    const logsAsRead = [...landing.values()].every((log) => now.includes(log.head))
    if (!logsAsRead || !same(others(was), others(now))) return held("another commit changed these paths after this change was captured")
  }
  if (parent && head !== parent) {
    const advance = git(spawnGit, root, ["merge-base", "--is-ancestor", parent, head])
    if (advance.status === 1) return held(`nothing was committed: ${branch} no longer descends from the checked commit; inspect its history before retrying`)
    if (!advance.ok) return { state: "unknown", reason: `Git could not check the history of ${branch}: ${advance.stderr}; read back again before retrying` }
  }
  const index = indexEntries(root, paths, spawnGit)
  if (index === null) return { state: "unknown", reason: "Git could not read the index at these paths" }
  if (index.some((entry) => entry.stage !== "0")) return held("the index holds a merge conflict at these paths")
  const staged = index.map((entry) => `${entry.mode} ${entry.sha}\t${entry.path}`).sort()
  if (!same(staged, wanted)) return held("the shared index holds something other than the captured change at these paths (another session's staged work, or a later edit); it is left exactly as it is")
  const edits = capture.checkWorktree?.()
  if (edits) return edits
  if (asOnDisk) {
    // `git diff` compares only files in the index, so a captured deletion is looked for by itself. Git knows a name that differs only in case, and follows no link.
    const captured = new Set(wanted.map((line) => detailsAndPath(line)[1]))
    const gone = paths.filter((file) => !captured.has(file))
    const back = gone.length === 0 ? { ok: true, stdout: "" } : git(spawnGit, root, ["--literal-pathspecs", "ls-files", "-z", "--others", "--", ...gone])
    if (!back.ok) return { state: "unknown", reason: `Git could not say which deleted files are back: ${back.stderr}` }
    if (back.stdout.split("\0").some((file) => gone.includes(file))) return held("a file whose deletion was captured is on disk again")
    const disk = changedNames(["diff", "--name-only", "-z", "--", ...paths], (args, env) => git(spawnGit, root, ["--literal-pathspecs", ...args], { env }))
    if (!disk.ok) return { state: "unknown", reason: `Git could not compare the files on disk: ${disk.stderr}` }
    if (disk.stdout !== "") return held("the files on disk are not what was captured any more")
    const ignored = git(spawnGit, root, ["--literal-pathspecs", "ls-files", "-z", "--cached", "--ignored", "--exclude-standard", "--", ...paths])
    if (!ignored.ok) return { state: "unknown", reason: `Git could not say which files are ignored: ${ignored.stderr}` }
    const known = new Set(now.map((line) => detailsAndPath(line)[1]))
    if (ignored.stdout.split("\0").some((file) => file !== "" && !known.has(file))) return held("a new file was put on Git's ignore list after it was captured")
  }
  return { state: "ready", reason: "the index holds exactly the captured change, HEAD does not yet, and nothing else changed these paths", head }
}

/** Exit codes the route's steps branch on: done is 0 (committed or finished), ready (read-only run, nothing changed), held, unknown, and 2 for bad usage. */
const EXITS = defineExitCodes([
  ...BASE_EXIT_CODES,
  { code: 3, name: "ready", short: "ready", meaning: "ready: a read-only run found the change finishable; nothing was changed" },
  { code: 4, name: "held", short: "held", meaning: "held: a check failed, so nothing was committed; only a person can say what is right" },
  { code: 5, name: "unknown", short: "unknown", meaning: "unknown: where the change stands could not be read" },
])
const EXIT_OF = { committed: "ok", finished: "ok", ready: "ready", held: "held" }

const finishCli = ({ spawnGit, env }) => defineCli({
  name: "finish-commit",
  about: ["Finishes a commit Desk could not finish, from the captured change a route carries: reads where it stands and, with --commit, commits exactly it once. Prints the answer as one JSON value."],
  exits: EXITS,
  command: defineCommand({
    name: "finish-commit",
    summary: "Read where a captured change stands and, with --commit and only when every check passes, commit exactly it once.",
    effect: "private",
    output: "one JSON value",
    text: (answer) => JSON.stringify(answer),
    exit: (answer) => EXIT_OF[answer.state] ?? "unknown",
    flags: {
      root: { type: "string", required: true, placeholder: "<checkout>", description: "The checkout the change was made in." },
      branch: { type: "string", placeholder: "<branch>", description: "The branch the change was committed on." },
      before: { type: "string", placeholder: "<HEAD>", description: "The HEAD the change was made on." },
      message: { type: "string", description: "The commit message." },
      "capture-id": { type: "string", placeholder: "<id>", description: "Desk's record of the change, instead of --branch, --before and --entry; --path and --message must match it." },
      path: { type: "string", repeat: true, description: "A path of the change." },
      entry: { type: "string", repeat: true, placeholder: "<mode sha<TAB>path>", description: "A captured index entry, as `mode sha<TAB>path`." },
      commit: { type: "boolean", description: "Commit the change; without it nothing is changed." },
      "check-archive": { type: "boolean", description: "Check whether task_archive can retry an unstaged move after another commit saved the log. Read only." },
    },
    run: (input) => {
      const options = { root: input.root, branch: input.branch, before: input.before, message: input.message, captureId: input["capture-id"], paths: input.path ?? [], expected: input.entry ?? [], commit: input.commit === true, checkArchive: input["check-archive"] === true }
      try {
        return options.captureId === undefined ? finishCommit({ ...options, spawnGit, env }) : finishRecorded(options, { spawnGit, env })
      } catch (error) {
        return { state: "unknown", reason: error.message }
      }
    },
  }),
})

/** Runs the command line and returns its exit code: 0 done, 3 ready, 4 held, 5 unknown, 2 usage (one line on stderr). */
export function runFinishCommitCli(argv = process.argv.slice(2), { spawnGit = spawnSync, env = process.env, out = process.stdout, err = process.stderr } = {}) {
  // The kit names the tool twice for a command named like it.
  return runCli(finishCli({ spawnGit, env }), argv, { stdout: out, stderr: err })
}

/**
 * A finish that names Desk's record by its id: the record supplies the change, and the command line must name the same checkout,
 * paths and message as the record, or the finish is held. The archive check keeps the record for repeat verification.
 */
function finishRecorded(options, { spawnGit, env }) {
  const stateDir = resolveDeskStateDir({ env })
  const loaded = readCaptureRecord({ stateDir, id: options.captureId })
  if (loaded.error) return held(loaded.error)
  const { record } = loaded
  if (record.card !== undefined) return held("Use task_update on the card to check its writer before finishing the interrupted save.")
  if (record.root !== options.root) return held("Desk's record of this change is for another checkout, so it is not finished from here")
  if (JSON.stringify([...record.paths].sort()) !== JSON.stringify([...options.paths].sort())) return held("the paths named are not the paths Desk recorded for this change")
  if (record.message !== options.message) return held("the message named is not the one Desk recorded for this change")
  const answer = finishCommit({ root: record.root, paths: record.paths, expected: record.expected, before: record.before, branch: record.branch, message: record.message, commit: options.commit, checkArchive: options.checkArchive, wrote: record.wrote, recorded: true, spawnGit, env })
  if (!options.checkArchive && (answer.state === "committed" || answer.state === "finished")) removeCaptureRecord({ stateDir, id: record.id })
  return answer
}

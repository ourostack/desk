// desk_save — commit files the agent wrote directly (Write/Edit), not through
// a structured Desk tool: a planning doc, a spec, a report.
//
// Every other write tool stages and commits exactly the path(s) it wrote,
// synchronously in the call (M4-6 Part 2). desk_save gives hand-written files
// the same treatment: `git add -- <paths>` then `git commit -- <paths>`, so
// writing the file and calling desk_save is the same amount of effort as
// writing it and stopping, and it's the path that leaves nothing uncommitted.
// Pushing is a later part.
//
// `paths` are given relative to the desk root, exactly as every other tool's
// path-shaped fields are. On a crew desk (`--person <alias>`), each path must
// resolve inside that alias's `desks/<alias>/` write prefix — desk_save never
// commits on another participant's behalf. `files` may also write the crew's `_shared/`, which belongs to everyone.
//
// A client with no filesystem of its own (claude.ai, through hosted Desk) passes `files` instead: each entry's
// content is written to its desk-relative path and committed with `paths`. Every entry is checked before any is
// written, so a refused call writes nothing.

import * as path from "node:path"
import { existsSync, mkdirSync, writeFileSync, statSync, lstatSync, realpathSync, readFileSync, readlinkSync, constants as fsConstants, promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { canonicalPath, personPrefix, isPathContained, resolveWriteTarget } from "../util/paths.js"
import { otherDeskOwning, otherDeskContaining } from "../util/desk-owner.js"
import { readMachineDesks } from "../desk/machine-desks.js"
import { isLiveCardPath } from "../desk/card-commit-guard.js"
import { commitHashAnswer, headSha } from "./task.js"
import { readCommittedCard } from "./committed-card.js"
import { parseMarkdownText } from "../util/fm.js"
import { COMMIT_RETRY_TIMEOUT_MS, gitRepositoryState, saveIndexRefusal, hasUnmergedPath, hasUnstagedWork, whyNotSaved, ignoredUnder, stagedChanges, stagedEntries, stagedSince, emptyTree, entryOnDisk, changedBetween, unstagedFiles, repositoryPrefix, literalPath, fitsCommandLine, headOf, onlyStaged, standingSince, versionsSince, stagePaths, commitPaths, commitIndexPaths } from "../util/git-stage.js"
import { beforeWrite } from "../util/newer-text.js"
import { commitFailure, commitRoute, heldFileRouteFor, withNext } from "../util/route-around.js"
import { GIT_MAX_OUTPUT, detailsAndPath, git, operationAnswer, treeLines } from "../util/cas-commit.js"
import { deskFailure } from "../runtime/desk-failure.js"
import { isHosted } from "../runtime/hosted.js"
import { deskPushReceipt, schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"
import { admitContent, assertCleanContentTarget } from "../desk/content-home.js"
import { scratchPathWarning } from "../desk/scratch-paths.js"
import { handoffReference, isHandoffPath } from "../desk/handoff-reference.js"
import { readableFile, readablePath } from "../indexer/discover.js"
import { assertExpectedRevision, fileRevision, parseExpectedRevision } from "../util/revision.js"
import { readOnlyEnv } from "../util/read-only-git.js"
import { readToolCommits } from "../util/tool-commits.js"

// `desk` is resolved by callTool. Keep the fields next to the handler so a
// field added to its reads is a field added here in the same diff.
// __tests__/tool_schema_parity.test.js checks this against the tool's
// declared schema in tool-schemas.js.
export const DESK_SAVE_FIELDS = ["desk", "paths", "files", "message", "tidy", "content_home", "expected_hash", "expected_mtime"]

const TIDY_TRAILER = "Desk-Tidy: true"

function pathsInput(value) {
  let parsed = value
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value)
    } catch {
      throw Object.assign(new Error("desk_save: Pass `paths` as a non-empty array of path strings: `paths` must be a non-empty array of path strings (got a string that is not valid JSON)"), { code: "desk_save_paths_must_be_a_non_2" })
    }
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((p) => typeof p === "string" && p.trim() !== "")
  ) {
    throw Object.assign(new Error("desk_save: Pass `paths` as a non-empty array of path strings: `paths` must be a non-empty array of path strings"), { code: "desk_save_paths_must_be_a_non" })
  }
  return parsed
}

const MAX_FILE_BYTES = 1024 * 1024
const FILES_SHAPE = "`files` must be a non-empty array of { path, content } objects whose path and content are strings"
const filesShape = (detail) =>
  new Error(deskFailure({
    code: "desk_save_files_shape",
    thing: "desk_save: files",
    probably: `${FILES_SHAPE}${detail}`,
    look: "read the `files` description in the `desk_save` tool schema",
    keepWorking: "nothing was saved, so keep working and call desk_save again with the files",
    fix: 'call desk_save with {"files":[{"path":"<path in the desk>","content":"<text>"}]}',
  }))
// Git reads these in a pathspec as a pattern or as magic, so `git add -- <path>` could stage files the call never wrote.
const PATHSPEC_SPECIAL = /[*?[\\]|^:/u
const EXCLUSION = /^:(?:\/*[!^]|\([^)]*\bexclude\b)/u

function filesInput(value) {
  let parsed = value
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value)
    } catch {
      throw filesShape(" (got a string that is not valid JSON)")
    }
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((entry) => entry !== null && typeof entry === "object" && typeof entry.path === "string" && typeof entry.content === "string")
  ) {
    throw filesShape("")
  }
  return parsed
}

// Why `files` may not write to this desk-relative path, or null when it may. Checked on the path as given and again on where it leads through symlinks.
function pathRefusal(relativePath) {
  const parts = relativePath.toLowerCase().split("/").filter((part) => part !== "" && part !== ".")
  if (parts.length === 0) return "it names no file"
  if (parts.includes("..")) return "it climbs out of its folder with `..`"
  if (parts.includes(".git")) return "it is inside a .git folder"
  if (parts[0] === ".state") return "it is inside .state/, which Desk keeps for itself"
  if (parts[0] === ".github" && parts[1] === "workflows") return "it is a GitHub Actions workflow, which the desk's push credentials cannot push"
  return null
}

// Where `absolute` really leads, through the real path of its deepest existing folder, and what is there now.
// resolveWriteTarget has already refused a path with a file in the middle of it and a link it cannot resolve, so what is
// left is a missing tail. Any other error (no permission, say) is not caught here: it ends the call, so nothing is written.
function inspectTarget(absolute) {
  let ancestor = path.dirname(absolute)
  while (lstatSync(ancestor, { throwIfNoEntry: false }) === undefined) ancestor = path.dirname(ancestor)
  const resolved = path.join(realpathSync.native(ancestor), path.relative(ancestor, absolute))
  return { resolved, existing: lstatSync(resolved, { throwIfNoEntry: false }) }
}

// Every `files` entry, checked before any is written. Returns each entry's absolute target. Containment and symbolic links
// are resolveWriteTarget's job (the one confined-write helper the other write tools use); the checks here are the ones it lacks.
async function checkFiles(deskRoot, person, effectiveRoot, files, topLevel, spawnGit) {
  const realRoot = realpathSync.native(deskRoot)
  const sharedRoot = path.resolve(deskRoot, "_shared")
  const seen = new Set()
  const checked = []
  for (const { path: relativePath, content, expected_hash, expected_mtime } of files) {
    const refuse = (why, { code = "desk_save_files_cannot_write" } = {}) => Object.assign(new Error(`desk_save: Fix or drop that entry in \`files\`: \`files\` cannot write ${relativePath}: ${why}`), { code })
    if (relativePath.includes("\0")) throw refuse("the path holds a NUL character", { code: "desk_save_path_nul" })
    if (path.isAbsolute(relativePath)) throw refuse("give the path relative to the desk root", { code: "desk_save_path_absolute" })
    if (PATHSPEC_SPECIAL.test(relativePath)) throw refuse("the path holds *, ?, [ or a backslash, or starts with :, which Git would read as a pattern", { code: "desk_save_path_pathspec" })
    const given = pathRefusal(relativePath)
    if (given !== null) throw refuse(given)
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) throw refuse("the content is over 1 MiB", { code: "desk_save_content_too_large" })
    const absolute = path.resolve(deskRoot, relativePath)
    const shared = person && isPathContained(sharedRoot, absolute) && absolute !== sharedRoot
    if (!shared && !isPathContained(effectiveRoot, absolute)) throw refuse("it is outside the resolved write prefix", { code: "desk_save_path_outside_prefix" })
    if (seen.has(absolute)) throw refuse("it is listed twice", { code: "desk_save_path_listed_twice" })
    seen.add(absolute)
    try {
      const [writer, base] = shared ? [null, deskRoot] : [person, effectiveRoot]
      await resolveWriteTarget({ deskRoot, person: writer, segments: path.relative(base, absolute).split(path.sep) })
    } catch (error) {
      throw refuse(error.message)
    }
    const { resolved, existing } = inspectTarget(absolute)
    if (existing?.isSymbolicLink()) throw refuse("the file there is a symbolic link", { code: "desk_save_target_symlink" })
    if (existing !== undefined && !existing.isFile()) throw refuse("what is there is not a file", { code: "desk_save_target_not_file" })
    const real = path.relative(realRoot, resolved).split(path.sep).join("/")
    const leads = pathRefusal(real)
    if (leads !== null) throw refuse(`it leads through a symbolic link to a path where ${leads}`, { code: "desk_save_path_via_symlink" })
    if (shared && !isPathContained(path.join(realRoot, "_shared"), resolved)) throw Object.assign(new Error(`desk_save: Pass the real path of ${relativePath}: a symbolic link takes it out of _shared/, so nothing was written`), { code: "desk_save_path_via_symlink" })
    const known = [expected_hash, expected_mtime, topLevel.expected_hash, topLevel.expected_mtime].some((value) => value !== undefined)
    const hidden = shared && await checkShared({ deskRoot, person, absolute, resolved, existing, content, relativePath, known })
    // Many sessions write one card, so its uncommitted text may be another session's only copy.
    if (!shared && isLiveCardPath(real) && existing !== undefined && !known && readFileSync(resolved, "utf8") !== content &&
      (hasUnstagedWork(deskRoot, [real], spawnGit) || stagedChanges(deskRoot, [real], spawnGit)?.length !== 0)) {
      throw Object.assign(new Error(`desk_save: Read the card with desk_search {"path":${JSON.stringify(relativePath)}}, keep its uncommitted changes, and pass its \`hash\` as that entry's \`expected_hash\`: ${relativePath} holds changes nobody has committed, so nothing was written`), { code: "desk_save_card_uncommitted" })
    }
    checked.push({ absolute, content, relativePath, hidden, created: existing === undefined, before: shared ? (existing === undefined ? null : readFileSync(resolved)) : undefined })
  }
  return checked
}

// Everyone in a Crew edits `_shared/`, and `content` replaces the whole file, so it must be one this agent has read. Returns whether search will skip the file because of its name.
async function checkShared({ deskRoot, person, absolute, resolved, existing, content, relativePath, known }) {
  const rel = path.relative(deskRoot, absolute).split(path.sep).join("/")
  const hidden = !(await readablePath(deskRoot, rel, { person }))
  if (existing !== undefined && !hidden && !(await readableFile(deskRoot, rel, { person }))) {
    throw Object.assign(new Error(`desk_save: Pass the path as desk_search lists it, not ${relativePath}: the file there goes by another spelling or is linked from elsewhere, so nothing was written`), { code: "desk_save_shared_file_unreadable" })
  }
  if (existing !== undefined && !known && readFileSync(resolved, "utf8") !== content) throw unreadShared(relativePath, hidden)
  return hidden
}

const unreadShared = (relativePath, hidden) => Object.assign(new Error(`desk_save: Read the file ${hidden ? "in the repository, since desk_search skips its name" : `with desk_search {"path":${JSON.stringify(relativePath)}}`}, keep what others wrote, and pass its ${hidden ? "SHA-256" : "\`hash\`"} as that entry's \`expected_hash\`: everyone in this Crew can edit ${relativePath}, so nothing was written`), { code: "desk_save_shared_file_unread" })

// O_NOFOLLOW: a symbolic link put at the target after the check fails the open instead of being written through.
async function writeFiles(checked, deskRoot, search) {
  for (const { absolute } of checked) beforeWrite(absolute, { rewrite: true })
  // Another person's save may have landed since the check. This look and the writes below are one step for this process, with nothing awaited between.
  for (const { absolute, before, relativePath, hidden } of checked) {
    if (before === undefined) continue
    const now = existsSync(absolute) ? readFileSync(absolute) : null
    if (before === null ? now !== null : now === null || !before.equals(now)) throw unreadShared(relativePath, hidden)
  }
  for (const { absolute, content } of checked.filter((each) => each.before !== undefined)) {
    mkdirSync(path.dirname(absolute), { recursive: true })
    writeFileSync(absolute, content, { flag: fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW })
  }
  for (const { absolute, content } of checked.filter((each) => each.before === undefined)) {
    await fs.mkdir(path.dirname(absolute), { recursive: true })
    const handle = await fs.open(absolute, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW, 0o644)
    try {
      await handle.writeFile(content, "utf8")
    } finally {
      await handle.close()
    }
  }
  for (const { absolute } of checked) search?.noteChange(path.relative(deskRoot, absolute))
}

/**
 * desk_save
 *
 * Input:
 *   {
 *     paths?: string[],  // relative to the desk root
 *     files?: { path: string, content: string }[],  // UTF-8 text to write, then commit; at least one of paths, files
 *     message: string,   // the commit message
 *     tidy?: boolean,    // commit the desk tidy (or its undo): see below
 *   }
 *
 * `tidy: true` commits housekeeping that moved task cards. `paths` are the old and new path of every move, plus any file the tidy fixed or recorded
 * (`_meta/organization.json`). Moves and renames are already staged by task_update, track_update or `git mv`; files that hold
 * unstaged changes are staged here. A task card that was edited, not only moved, is committed too, and `card_note` names it. The commit is limited to `paths`, so other staged work stays staged, and the message ends with the
 * `Desk-Tidy: true` trailer (added when missing) so reports count it as housekeeping. The same call commits the undo of a tidy after
 * `git revert --no-commit` once a revert that applied cleanly is ended with `git revert --quit`; while the revert is still in progress, or a listed
 * path is in conflict, it holds and commits nothing (#632).
 *
 * Refuses (throws) any path that resolves outside the resolved --person
 * write prefix — a crew participant can commit only their own paths.
 *
 * `files` (refused with `tidy: true`) are written before staging and join `paths` in the commit. Each path must be
 * relative, with no `..`, `.git`, a leading `.state/` or `.github/workflows/` (any case), no Git
 * pathspec pattern characters, content of at most 1 MiB, no symbolic link at the target, and must lead, through the
 * real path of its deepest existing folder, inside the desk and the write prefix. Any failure refuses the whole call
 * before a byte is written.
 *
 * Stages exactly `paths` (`git add -A -- <paths>`, never repo-wide) and commits them with `message`, `git commit -- <paths>`,
 * never `-a`. A deletion or rename already staged at a listed path (`git rm`, `git mv`) is committed too; a staged rename with only
 * one of its two paths listed is refused (throws), naming the other path to add. When none of `paths`
 * holds an unstaged change, an untracked file or a staged change — a path that was never actually written — desk_save
 * reports `nothing_to_commit` without staging or committing anything, so a
 * caller's typo or stale path never becomes an empty commit. A stage or
 * commit failure for paths that do hold real changes is reported the same
 * way, via `commit: { status: "failed", reason }`, distinguishing "nothing
 * to commit" as a Git-level failure from the benign case above. On a
 * non-Git desk, or when the desk root isn't a Git repository, there is
 * nothing desk_save can do, so it reports `nothing_to_commit` too.
 * If Git cannot answer whether the desk is a repository, it reports
 * `commit_failed` with the reason; supplied files remain on disk.
 *
 * A task card saved here is committed as it is written, and `card_note` names it and says when it is done without evidence.
 *
 * Returns: { status: "committed" | "nothing_to_commit" | "commit_failed" | "commit_unknown", commit?, desk_commit?, desk_pushed?, desk_note? }: a commit made here reports
 * its short sha as `desk_commit` (left out when Git cannot say). `desk_push` distinguishes pending, deferred, blocked and local saves.
 * A branch-bound desk that publishes synchronously reports that published commit and `desk_pushed: true`; `checkout` and
 * `checkout_note` distinguish a local copy committed without replacing earlier history from a failed local commit.
 */
function tidyTrailer(message) {
  const trimmed = message.replace(/\s+$/u, "")
  return trimmed.split("\n").at(-1).trim() === TIDY_TRAILER ? trimmed : `${trimmed}\n\n${TIDY_TRAILER}`
}

// The `commit` part of an answer when nothing was committed; `desk_save` leads the whole answer with its next step.
const unlistedStep = (root, listing) => ({ step: "Git couldn't list the other files those commits changed. Before you save again, check here for files you didn't change, and restore them from HEAD, or the save puts their old version back.", argv: ["git", "-C", root, "diff", "--cached", "--name-only", "HEAD", "--", ...listing] })

const behindStep = (root, files, lead, since = "") => ({ step: `${lead} ${files.length === 1 ? "a file" : `${files.length} files`}${since}, and this checkout still has the old version, which the next save would put back.`, argv: ["git", "-C", root, "restore", "--source=HEAD", "--staged", "--worktree", "--", ...files.map(literalPath)] })

const stagedSteps = (root, name, entries) => entries === null
  ? [{ step: `Git couldn't list what is staged at ${name}. If this shows a staged change there, copy that version somewhere outside the desk before you save again, because the next save replaces it.`, argv: ["git", "-C", root, "diff", "--cached", "HEAD", "--", literalPath(name)] }]
  : entries.map((entry) => ({ step: `Git also holds a staged version of ${entry.path} that is nowhere else. This prints it. Copy it somewhere outside the desk if you need it, because the next save of that file replaces it.`, argv: ["git", "-C", root, "cat-file", "-p", entry.sha] }))

// `name` is what is in the way of files in `theirs`, and `clash` says that the caller's own save put it there.
function inTheWaySteps(root, name, theirs, clash, spawnGit, wasFile = false) {
  const changed = theirs.filter((file) => file === name || file.startsWith(`${name}/`))
  const why = changed.length === 1 && changed[0] === name && !clash && !entryOnDisk(path.join(root, name))?.isDirectory() ? `this checkout has its own ${name}, which Git has no copy of` : `${name} can't be both a file and a folder`
  const staged = onlyStaged(root, name, spawnGit)
  return [
    { step: `Another commit changed ${changed.join(", ")}, and ${why}. Move everything of yours at ${name} to another name outside it, or delete it if you don't need it.` },
    ...stagedSteps(root, name, staged),
    { step: `Once nothing of yours is left at ${name}, run this to take their version. Then save yours under its new name, if it belongs on the desk.`, argv: ["git", "-C", root, "restore", "--source=HEAD", ...(staged?.length === 0 || (wasFile && staged !== null) ? ["--staged"] : []), "--worktree", "--", literalPath(name)] },
  ]
}

const watchSteps = (root, file, [flag, ...more]) => [
  { step: `Git was told not to look for changes in ${file}, and you have your own version of it here. Run this, or the next save leaves yours out and undoes theirs. If yours should stay out of the desk's history, copy it somewhere outside the desk before you take the other version.`, argv: ["git", "-C", root, "update-index", flag, "--", file] },
  ...more.map((other) => ({ step: `Then run this too: Git was told a second way not to look at ${file}, and needs a separate command for it.`, argv: ["git", "-C", root, "update-index", other, "--", file] })),
]

const failedCommit = (reason, route) => ({ status: "failed", reason, route_around: route })

// A commit that did not finish is never "nothing_to_commit": that word means there was nothing to save. `commit_unknown` is a commit that was cut off and may have landed.
// No capture is recorded for this one: committing it later would undo the other commit, so only a save that takes their change in can finish it.
// `found` is the files another commit changed between `base` and `now`, `moves` every staged change as `stagedChanges` lists it, `staged` maps a file to the entry Desk read for it (`""` for a deletion), `listing` is every path the call covers, `sure` is false when another commit landed before Desk had read what was changed here, so `staged` can hold that commit's changes, `had` is the files that held a change of the caller's when the call began, `removing` those the caller had deleted, `untracking` those the caller had taken out of Git and kept on disk, and `kept` says whether a file on disk is still the one the caller had.
function overtaken({ root, theirs: found, base, now, moves, staged, listing, sure, had, removing, untracking, kept, supplied = new Map(), spawnGit, rereads = 3 }) {
  const git = (...args) => spawnGit("git", ["-C", root, ...args], { env: readOnlyEnv(), windowsHide: true, encoding: "utf8", timeout: 10_000, maxBuffer: GIT_MAX_OUTPUT })
  const since = othersInListing({ root, base, now, listing, staged, sure, had, removing, untracking, kept, supplied, theirs: found, spawnGit })
  const theirs = [...new Set([...found, ...(since?.changed ?? [])])].sort()
  const { roots: clashing, reason: clash } = clashes({ git, theirs, base, ours: [...[...staged].filter(([, entry]) => entry !== "").map(([file]) => file), ...supplied.keys()] })
  const roots = [...new Set([...clashing, ...(since?.keptOut ?? [])])]
  const settled = theirs.filter((file) => since?.done.has(file) && !supplied.has(file))
  // A folder where the file was isn't the file.
  const onDisk = (file) => since?.occupied.has(file) !== true && entryOnDisk(path.join(root, file)) !== undefined
  // The caller's copy can be the only one left, so no step may ask for it to be deleted.
  const outOfGit = theirs.filter((file) => !settled.includes(file) && since?.untracked.has(file) && !supplied.has(file) && onDisk(file))
  const mergeable = theirs.filter((file) => !settled.includes(file) && !outOfGit.includes(file) && !roots.some((name) => file === name || file.startsWith(`${name}/`)))
  const specs = theirs.map(literalPath)
  const read = base === "" ? ["log", "-p", "--reverse", now] : ["diff", base, now]
  const steps = [{ step: "Read what other commits changed in these files since this save began.", argv: ["git", "-C", root, ...read, "--", ...specs] }]
  if (since === null) {
    steps.push(unlistedStep(root, listing))
  } else if (since.behind.length > 0) {
    steps.push(behindStep(root, since.behind, "Whichever you choose below, run this first. Those commits also changed", " you didn't"))
  }
  steps.push(...roots.flatMap((name) => inTheWaySteps(root, name, theirs, clashing.includes(name), spawnGit)))
  if (settled.length > 0) {
    steps.push({ step: `Another commit already left ${settled.join(", ")} the way you wanted, so nothing is left to do there.${mergeable.length > 0 || roots.length > 0 ? "" : " If you were saving anything else, make the same desk_save call again."}` })
  }
  if (outOfGit.length > 0) {
    steps.push({ step: `The desk no longer has ${outOfGit.join(", ")} in Git, and what you have on disk is still here. If you wanted that, nothing is left to do there${mergeable.length > 0 || roots.length > 0 ? "" : ", and the same desk_save call without it saves anything else"}. If it belongs on the desk, include it when you save again.` })
  }
  const withdrawn = mergeable.filter((file) => since?.withdrawn.has(file) && !since.occupied.has(file))
  if (withdrawn.length > 0) {
    const [missing, back] = [withdrawn.filter((file) => !onDisk(file)), withdrawn.filter(onDisk)]
    const what = [
      ...(back.length > 0 ? [`${back.join(", ")} on disk ${back.length === 1 ? "holds" : "hold"} text that another commit added and a later one took back or replaced, so saving it as it is would bring that text back.`] : []),
      ...(missing.length > 0 ? [`Another commit deleted ${missing.join(", ")} and a later one put it back, but it's still missing here, so saving now would delete it again.`] : []),
    ].join(" ")
    steps.push({ step: `${what} If your own change there was anything else, it's gone from disk. Unless you did exactly this yourself, run this before anything below, then make your change again.`, argv: ["git", "-C", root, "restore", "--source=HEAD", ...(withdrawn.every((file) => since.withdrawn.get(file)) ? ["--staged"] : []), "--worktree", "--", ...withdrawn.map(literalPath)] })
  }
  for (const file of mergeable.filter((name) => since?.flagged.has(name))) {
    steps.push(...watchSteps(root, file, since.flagged.get(file)))
  }
  for (const file of [...mergeable, ...outOfGit]) {
    const blob = staged.get(file)?.split(" ")[1]
    const text = supplied.get(file)
    if (untracking.has(file) && since?.tracked.has(file) && onDisk(file)) {
      steps.push({ step: `You were taking ${file} out of Git, and another commit has put it back. Leave it if it should stay. If it should still go, run this before you save again; the file stays on disk.`, argv: ["git", "-C", root, "rm", "-q", "--cached", "--", literalPath(file)] })
    } else if (removing.has(file) && !outOfGit.includes(file)) {
      if (onDisk(file)) steps.push({ step: `You were deleting ${file}, and another commit has put it back. Leave it if it should stay. If it should still go, delete it once more before you save again.`, ...(since?.current.has(file) ? { argv: ["git", "-C", root, "rm", "-q", "--", literalPath(file)] } : {}) })
    } else if (text !== undefined) {
      if (!onDisk(file) || !readFileSync(path.join(root, file)).equals(Buffer.from(text, "utf8"))) steps.push({ step: `${file} no longer holds the \`content\` you passed. Start from that content again.` })
    } else if (blob !== undefined && !staged.get(file).startsWith("160000") && (!onDisk(file) || String(git("hash-object", "--", file).stdout).trim() !== blob)) {
      steps.push({ step: `${file} has changed on disk since Desk read it. This prints the version Desk read, which is the one you were saving.`, argv: ["git", "-C", root, "cat-file", "-p", blob] })
    } else if (blob === undefined && staged.get(file) !== "" && !onDisk(file) && !withdrawn.includes(file) && !since?.occupied.has(file)) {
      steps.push({ step: `The desk no longer has ${file}, and Desk hadn't read your version yet. If you wanted that, nothing is left to do there. If you had text in it, write it again.` })
    } else if (blob === undefined && since?.replaced.has(file) && !outOfGit.includes(file) && !withdrawn.includes(file)) {
      steps.push({ step: `${file} now holds another commit's version, and Desk hadn't seen what you had there. If your change isn't in it, make it again.` })
    }
  }
  const passed = mergeable.filter((file) => supplied.has(file))
  const hashes = passed.filter(onDisk).map((file) => `${file} ${createHash("sha256").update(readFileSync(path.join(root, file))).digest("hex")}`)
  if (mergeable.length > 0) steps.push({ step: ["To save yours as well, put their change into your version.",
    ...(passed.length > 0 ? [`For ${passed.join(", ")}, put the result in that entry's \`content\`, and leave out \`expected_mtime\`.`] : []),
    ...(hashes.length > 0 ? [`Pass \`expected_hash\` as the file stands now: ${hashes.join(", ")}.`] : []),
    ...(passed.length < mergeable.length ? ["Write it to the file on disk, or to its new path if you moved it, and leave out any `expected_hash` or `expected_mtime` you passed before. If you deleted the file, it's still gone from disk and you want that, change nothing."] : []),
    "Then make the same desk_save call again."].join(" ") })
  const occupied = [...new Set(mergeable.map((file) => since?.occupied.get(file)).filter((name) => name !== undefined))]
  // Giving up what replaced a folder brings back everything that was in it.
  const stagedThere = occupied.map((name) => [name, onlyStaged(root, name, spawnGit)?.filter((entry) => !theirs.includes(entry.path)) ?? null])
  const [beside, besideStaged] = [[], []]
  for (const [name, entries] of stagedThere) {
    for (const file of String(git("ls-tree", "-r", "-z", "--name-only", "HEAD", "--", name).stdout).split("\0").filter((file) => file !== "" && !theirs.includes(file))) {
      (entries?.every((entry) => entry.path !== file) ? beside : besideStaged).push(file)
    }
  }
  const both = [...new Set([...mergeable, ...beside, ...moves.filter((change) => change.paths.some((file) => mergeable.includes(file))).flatMap((change) => change.paths)])]
  const inHead = new Set(String(git("ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...both).stdout).split("\0"))
  const known = new Set([
    ...String(git("ls-files", "-z", "--", ...both.map(literalPath)).stdout).split("\0"),
    ...inHead,
  ])
  const [restored, extra] = [both.filter((file) => known.has(file)), both.filter((file) => !known.has(file) && !outOfGit.includes(file) && onDisk(file))]
  const removed = restored.filter((file) => !inHead.has(file) && onDisk(file))
  if (occupied.length > 0) steps.push({ step: `Or, to keep the other version instead, first move everything of yours at ${occupied.join(", ")} to another name outside it, because the next command deletes what is there.` }, ...stagedThere.flatMap(([name, entries]) => stagedSteps(root, name, entries)))
  if (mergeable.length > 0) steps.push({ step: `${occupied.length > 0 ? "Then, still only to keep the other version" : "Or, to keep the other version instead"}, ${restored.length > 0 ? `run this. It discards your changes to these files${removed.length > 0 ? ` and deletes ${removed.join(", ")} from disk, which the other version doesn't have` : ""}` : "discard yours"}${extra.length > 0 ? `; then delete ${extra.join(", ")}, which the other version doesn't have` : ""}.`,
    ...(restored.length > 0 ? { argv: ["git", "-C", root, "restore", "--source=HEAD", "--staged", "--worktree", "--", ...restored.map(literalPath)] } : {}) })
  if (besideStaged.length > 0) steps.push({ step: `If you kept the other version, run this too. It brings ${besideStaged.join(", ")} back on disk and leaves what is staged alone. Otherwise the next save deletes ${besideStaged.length === 1 ? "it" : "them"}.`, argv: ["git", "-C", root, "restore", "--source=HEAD", "--worktree", "--", ...besideStaged.map(literalPath)] })
  // A commit that landed while these steps were being worked out can have replaced more of the caller's text.
  const later = rereads > 0 ? headOf(root, spawnGit) : now
  if (later !== null && later !== now) return overtaken({ root, theirs: found, base, now: later, moves, staged, listing, sure, had, removing, untracking, kept, supplied, spawnGit, rereads: rereads - 1 })
  return failedCommit(`another commit changed ${theirs.join(", ")} while Desk was saving, so nothing was committed${clash}`, {
    overtaken: theirs,
    summary: "Another commit changed these files while Desk was saving. Take that change in and save again, or keep the other version.",
    steps,
    committed_locally_when: { argv: ["git", "-C", root, "diff", "--quiet", "HEAD", "--", ...specs], expect: "exits 0 once HEAD holds these files as they are here" },
  })
}

// The files the caller had changed as the call began (`had`), those of them they had deleted (`removing`), and those they had taken out of Git and kept on disk (`untracking`), by path from `root`. `waiting` and `staged` are what Desk first read as unstaged and staged, and `begun` is HEAD after that. `kept` says whether a file on disk is still the one that was there then. The disk is looked at before HEAD, so a deletion that lands later isn't taken for the caller's.
// A commit that landed before that read makes each file it touched look changed here, or gone. One this checkout holds as `base` did, and one missing here because that commit deleted it, isn't the caller's doing.
function callersChanges({ root, prefix, base, listing, waiting, staged, spawnGit }) {
  const fromRoot = (file) => path.posix.relative(prefix, file)
  const names = (changes) => changes.map((change) => change.path)
  const gone = (file) => {
    const entry = entryOnDisk(path.join(root, fromRoot(file)))
    return entry === undefined || entry.isDirectory()
  }
  const all = [...waiting, ...names(staged)]
  const missing = all.filter(gone)
  const onDisk = (file) => {
    const absolute = path.join(root, file)
    const found = entryOnDisk(absolute)
    if (found?.isSymbolicLink()) return `link ${readlinkSync(absolute)}`
    return found?.isFile() ? `${found.mode & 0o100} ${createHash("sha256").update(readFileSync(absolute)).digest("hex")}` : undefined
  }
  const first = new Map([...new Set(all.map(fromRoot))].map((file) => [file, onDisk(file)]))
  const kept = (file) => first.get(file) !== undefined && first.get(file) === onDisk(file)
  const begun = headOf(root, spawnGit)
  const untracking = new Set(staged.filter((change) => change.entry === "" && !waiting.includes(change.path) && !gone(change.path)).map((change) => fromRoot(change.path)))
  const answer = (had, removing) => ({ begun, kept, untracking, had: had.map(fromRoot), removing: removing.map(fromRoot) })
  if (begun === base || begun === null || base === null) return answer(all, missing)
  const against = base === "" ? emptyTree(root, spawnGit) : base
  const since = new Set(names((against === null ? null : stagedEntries(root, listing, spawnGit, against)) ?? staged))
  const open = new Set([...(unstagedFiles(root, prefix, listing, spawnGit, { submodules: false }) ?? []), ...names(stagedEntries(root, listing, spawnGit) ?? [])])
  const early = versionsSince(root, listing, base, begun, spawnGit)
  if (early === null) return { ...answer(all, missing), begun: null }
  const had = [...waiting, ...names(staged).filter((file) => since.has(file))]
  return { ...answer(had, had.filter((file) => gone(file) && open.has(file))), early }
}

// The files in `listing` that commits between `base` and `now` changed and that need something from the caller. `changed`, beyond `theirs`, hold a version the next save would put over one of those commits, or lost a change of the caller's to them,
// and `lost` is the second kind alone. `behind` are only out of date here. `replaced` is every file this checkout holds as one of those commits left it, `current` those it holds as HEAD does, `ahead` those edited here on top of HEAD's version, `keptOut` what is in the way of a file they added, `occupied` the same for each file they changed, by that file, `untracked` those in neither the index nor HEAD, `withdrawn` those standing on disk as one of those commits left them and a later one no longer does, a deletion included, unless the caller passed that text (`supplied`), with whether its index entry can be replaced without losing a version held nowhere else, `tracked` those in the index, `missing` those HEAD holds that aren't on disk, where the index holds nothing that isn't in history, and `flagged` those on disk and changed here that Git was told not to look at.
// `done` is every file that already stands, here and in HEAD, as the caller wanted it, whoever committed it. `kept` says whether a file on disk is still the one the caller had. Null when Git fails.
function othersInListing({ root, base, now, listing, staged, sure, had, observed, removing, untracking, kept, supplied = new Map(), theirs = [], spawnGit }) {
  const standing = standingSince(root, listing, base, now, spawnGit)
  if (standing === null) return null
  const [changed, behind, lost, replaced, current, ahead, keptOut, finished, untracked, tracked, missing, withdrawn, flagged, occupied] = [[], [], [], new Set(), new Set(), new Set(), new Set(), new Set(), new Set(), new Set(), new Set(), new Map(), new Map(), new Map()]
  for (const [file, { base: was, head, index, disk, versions, keptOut: inTheWay, flags }] of standing) {
    if (head === was && [...versions].every((version) => version === was)) continue
    const committed = (held) => held !== null && (held === was || held === head || versions.has(held))
    const [same, untouched] = [index === head && disk === head, index === was && disk === was]
    if (same) current.add(file)
    if (index === head && !committed(disk)) ahead.add(file)
    if (disk === "" && head !== "" && (index === "" || committed(index))) missing.add(file)
    if (flags !== undefined && disk !== "") flagged.set(file, flags)
    const nowhere = index === "" && head === ""
    if (nowhere) untracked.add(file)
    if (index !== "") tracked.add(file)
    // A file the caller took out of Git that is back in it isn't done, though the disk never changed.
    const done = (nowhere && untracking.has(file) && kept(file)) || same && (((sure || observed?.has(file)) && !untracking.has(file) && (staged.get(file) === head || kept(file))) || (removing.has(file) && head === ""))
    if (done) {
      finished.add(file)
      continue
    }
    if (!nowhere && disk !== head && disk !== was && versions.has(disk) && !supplied.has(file)) withdrawn.set(file, committed(index) || staged.get(file) === index)
    if (inTheWay !== undefined) {
      if (was === "") keptOut.add(inTheWay)
      else occupied.set(file, inTheWay)
      changed.push(file)
    } else if (!committed(index) || !committed(disk)) {
      // Taken back, their change leaves nothing for the caller's own version to undo. A version they took back would undo that.
      if (head !== was || (committed(disk) && disk !== head)) changed.push(file)
    } else {
      if (!untouched || head === was) replaced.add(file)
      const gone = had.has(file) || (!sure && (!untouched || head === was))
      if (gone) lost.push(file)
      if (gone || (nowhere && disk !== "")) changed.push(file)
      else if (!same) behind.push(file)
    }
  }
  const beyond = (files) => files.filter((file) => !theirs.includes(file))
  return { changed: beyond(changed), behind: beyond(behind), lost, replaced, current, ahead, keptOut, untracked, tracked, missing, withdrawn, flagged, occupied, done: finished, standing }
}

function unknownPeer(root, files) {
  const reason = `The Git history check failed or was cut off. Check which changes to ${listOf(files)} reached HEAD before saving again.`
  const route_around = {
    summary: reason,
    steps: [
      { step: "Read the latest changes to these files.", argv: ["git", "-C", root, "log", "-1", "-p", "--", ...files.map(literalPath)] },
      { step: "Compare what remains staged and on disk. Preserve both versions until you know which changes landed.", argv: ["git", "-C", root, "status", "--short", "--", ...files.map(literalPath)] },
    ],
  }
  return { status: "commit_unknown", next: `${reason} Follow commit.route_around.steps.`, commit: { status: "unknown", reason, route_around } }
}

// A peer can take any part of the index between add and either staged diff. Keep the proven entries in the commit comparison,
// so that even a second peer changing one of them during a partial save must win the same branch comparison.
function peerSnapshot({ root, prefix, base, listing, read, caller, had, before, waiting, spawnGit }) {
  const now = read.against === undefined ? base : headOf(root, spawnGit)
  // Changes to one path before the initial read tell us nothing about who edited the other paths.
  const observed = new Set(had.filter((file) => !caller.early?.has(file) || now !== caller.begun))
  const since = now === base || now === null ? null : othersInListing({ root, base, now, listing, staged: new Map(), ...caller, observed, spawnGit })
  const credited = [], conflicts = []
  if (read.against !== undefined && observed.size > 0) {
    if (since === null) return null
    const pending = new Set(read.everything.flatMap((change) => change.paths))
    for (const file of observed) {
      const name = prefix + file
      if (pending.has(name)) continue
      if (since.done.has(file)) credited.push({ path: name, entry: since.standing.get(file).head })
      // An unstaged edit can cancel a staged one, leaving the original version in place.
      else if (since.standing.has(file) || !waiting.includes(name) || !before.some((entry) => entry.path === name)) conflicts.push(file)
    }
  }
  return { now, since, credited, conflicts }
}

function checkPeer(root, files, now, spawnGit, beaten) {
  const later = headOf(root, spawnGit)
  if (later === now) return null
  // A branch can also move backwards. An empty range of new commits doesn't prove that the trees still match.
  const specs = files.map(literalPath)
  const before = treeLines(spawnGit, root, now, specs)
  const after = later === null ? null : treeLines(spawnGit, root, later, specs)
  if (before === null || after === null) return unknownPeer(root, files)
  const different = new Set(before)
  for (const line of after) if (!different.delete(line)) different.add(line)
  const theirs = [...new Set([...different].map((line) => line.slice(line.indexOf("\t") + 1)))]
  return theirs.length === 0 ? null : beaten({ theirs, now: later })
}

// Keep the exact revision checked, not HEAD at the time of writing: a commit can land even after the last read.
const checkedRef = (root) => `refs/worktree/desk-save-checked/${createHash("sha256").update(canonicalPath(root)).digest("hex")}`

// A reset to an ancestor starts over. A merge or an amend can still contain changes this checkout has never seen.
function checkedBase(root, base, spawnGit) {
  const read = git(spawnGit, root, ["rev-parse", "--verify", "--quiet", checkedRef(root)])
  if (!read.ok && read.status !== 1) return null
  // A first receipt can fail to write. The local commit ledger still identifies the save.
  const previous = read.ok ? read.stdout.trim() : [...readToolCommits(root)].at(-1) ?? base
  if (base === previous) return base
  const back = git(spawnGit, root, ["merge-base", "--is-ancestor", base, previous])
  if (back.ok) return base
  return back.status === 1 ? previous : null
}

function batches(files) {
  if (fitsCommandLine(files)) return [files]
  const at = Math.floor(files.length / 2)
  return [...batches(files.slice(0, at)), ...batches(files.slice(at))]
}

// An edit already based on the new text isn't an old copy. Never infer this from a deletion or a binary diff.
function addedToHead(root, file, { base: was, head, index, disk }, base, now, spawnGit) {
  if (!head.startsWith("100") || disk === was || !disk?.startsWith(head.slice(0, 6)) || ![disk, head, was].includes(index)) return false
  const options = ["--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", "-U0", "--output-indicator-new=>", "--output-indicator-old=<"]
  const diff = git(spawnGit, root, ["diff", ...options, now, "--", literalPath(file)])
  if (!diff.ok || /^</mu.test(diff.stdout) || !/^>/mu.test(diff.stdout)) return false
  // Putting a line back that an intervening commit deleted also looks like an addition.
  const history = git(spawnGit, root, ["log", "--format=", "-m", ...options, base ? `${base}..${now}` : now, "--", literalPath(file)])
  const tips = base ? git(spawnGit, root, ["diff", ...options, base, now, "--", literalPath(file)]) : history
  const removed = new Set(`${history.stdout}\n${tips.stdout}`.split("\n").filter(line => line.startsWith("<")).map(line => line.slice(1)))
  return history.ok && tips.ok && !diff.stdout.split("\n").some(line => line.startsWith(">") && removed.has(line.slice(1)))
}

// A save of a different file mustn't acknowledge an older change in this checkout. Only move
// past that gap once the index and files are clean. A warning still records the tip it examined.
function rememberCheck(root, previous, base, now, spawnGit) {
  if (previous !== base) {
    const state = git(spawnGit, root, ["status", "--porcelain", "-z", "--", "."], { env: readOnlyEnv() })
    if (!state.ok || state.stdout) now = previous
  }
  return git(spawnGit, root, ["update-ref", "--no-deref", checkedRef(root), now]).ok
}

// What a save that committed still has to say: the files other commits changed since `base` that this checkout doesn't hold as HEAD does, where the next save would undo those commits (#4438), with the steps that end it.
// `raced` says another session's commit already held the change, so none is this save's; `own` is this save's commit, when it's known. Null when no other commit landed, or none left anything to do. Looks at the whole desk, because the next save may cover more than this one did.
function outOfDate({ root, base, previous, had, removing, untracking, kept, spawnGit, raced, own, restored, rereads = 3, listing = ["."] }) {
  const read = spawnGit("git", ["-C", root, "rev-list", "--first-parent", "--max-count=2", "HEAD"], { env: readOnlyEnv(), windowsHide: true, encoding: "utf8", timeout: 10_000 })
  const [now, parent = ""] = read.status === 0 ? String(read.stdout).trim().split("\n") : []
  const receipt = previous !== undefined
  const checked = () => receipt && !rememberCheck(root, previous, base, now, spawnGit) ? { files: [], steps: [unlistedStep(root, listing)] } : null
  if (now !== undefined && parent === base && !raced && now === own) return checked()
  const since = now === undefined ? null : othersInListing({ root, base, now, listing, staged: new Map(), sure: true, had, removing, untracking, kept, spawnGit })
  const others = since === null || own === undefined ? null : versionsSince(root, listing, base, now, spawnGit, own)
  if (since === null || (own !== undefined && others === null)) return { files: [], steps: [unlistedStep(root, listing)] }
  const stale = [...since.behind, ...since.changed].filter((file) => {
    if (since.current.has(file) || others?.has(file) === false) return false
    if (since.untracked.has(file)) return !untracking.has(file)
    return (receipt && !since.ahead.has(file)) || !addedToHead(root, file, since.standing.get(file), base, now, spawnGit)
  })
  const inTheWay = new Set([...since.keptOut, ...since.occupied.values()])
  // Restoring a former file now restores the whole directory, including any local drafts inside.
  for (const file of stale) {
    if (since.standing.get(file).head === "" && entryOnDisk(path.join(root, file))?.isDirectory()) inTheWay.add(file)
  }
  const blocked = (file) => [...inTheWay].find((name) => file === name || file.startsWith(`${name}/`))
  // Both copies here are in history already, so a restore loses nothing.
  const safe = new Set([...since.behind, ...since.lost])
  const behind = stale.filter(file => safe.has(file) && !blocked(file))
  const changed = stale.filter(file => !safe.has(file) || blocked(file))
  const unblocked = changed.filter((file) => blocked(file) === undefined)
  const missing = unblocked.filter(file => since.missing.has(file))
  const removed = unblocked.filter(file => since.untracked.has(file))
  const edited = unblocked.filter(file => !since.missing.has(file) && !since.untracked.has(file))
  const later = rereads > 0 ? headOf(root, spawnGit) : now
  if (later !== now) return outOfDate({ root, base, previous, had, removing, untracking, kept, spawnGit, raced, own, restored, listing, rereads: rereads - 1 })
  if (own !== undefined) for (const file of untracking) {
    if (since.standing.get(file)?.head) restored.push(file)
  }
  const unrecorded = checked()
  if (stale.length === 0) return unrecorded
  const steps = [
    ...(behind.length > 0 ? batches(behind).map(files => behindStep(root, files, "Run this. Other commits changed")) : []),
    ...[...new Set(changed.map(blocked).filter((name) => name !== undefined))].flatMap((name) => inTheWaySteps(root, name, changed, false, spawnGit, since.standing.get(name)?.head === "")),
    ...removed.map(file => ({ step: `Another commit took ${file} out of Git. Move your local copy outside the folder before saving it, or save that file by its exact path if it should go back in Git.` })),
    ...(missing.length > 0 ? batches(missing).map(files => ({ step: `Another commit changed ${files.join(", ")}, but ${files.length === 1 ? "it's" : "they're"} missing here, and the next save would delete that change too. Run this to bring ${files.length === 1 ? "it" : "them"} back. If the deletion was meant, delete ${files.length === 1 ? "it" : "them"} again after reading what changed.`, argv: ["git", "-C", root, "restore", "--source=HEAD", "--staged", "--worktree", "--", ...files.map(literalPath)] })) : []),
    ...edited.flatMap(file => stagedSteps(root, file, onlyStaged(root, file, spawnGit))),
    ...edited.filter((file) => since.flagged.has(file)).flatMap((file) => watchSteps(root, file, since.flagged.get(file))),
    ...(edited.length > 0 ? batches(edited).map(files => ({ step: `${files.join(", ")} changed here as well, and that change isn't saved. It may be another session's, so keep it. Read what the other commit did, merge it with the staged and local edits, then save the combined files by their exact paths before saving the folder.`, argv: ["git", "-C", root, ...(base === "" ? ["log", "-p", "--reverse", now] : ["diff", base, now]), "--", ...files.map(literalPath)] })) : []),
  ]
  return { files: stale.sort(), steps }
}

// A branch move without an index update looks like a staged reversal. Check before `git add` can
// overwrite the staged copy. A caller naming a file itself can still save a deliberate reversal.
function behindSinceSave(root, previous, listing, kept, spawnGit) {
  const stale = outOfDate({ root, base: previous, listing, raced: true, had: new Set(), removing: new Set(), untracking: new Set(), kept, spawnGit })
  if (!stale) return null
  if (!stale.files.length) return unknownPeer(root, listing)
  const reason = `Another commit changed ${listOf(stale.files)} since the last save. Saving the folder could undo it, so nothing was committed.`
  return commitNotMade(failedCommit(reason, {
    summary: reason, overtaken: stale.files,
    steps: [...stale.steps, { step: "Then save the folder again. If you merged edits, save those files by their exact paths first." }],
  }))
}

function withOutOfDate(answer, stale) {
  if (stale === null) return answer
  const { files, steps } = stale
  const what = files.length === 0 ? "Git couldn't say whether other commits left files out of date here"
    : `another commit changed ${listOf(files)}, and this checkout doesn't have that change`
  return { next: `Your save is committed, but ${what}. Follow out_of_date.steps before you save anything else on this desk, or that save can undo the other commit.`, ...answer, out_of_date: { files, steps } }
}

// The names one of `ours` and a file another commit added both need, one as a file and the other as a folder.
function clashes({ git, theirs, base, ours }) {
  const pairs = theirs.flatMap((file) => ours.filter((own) => own.startsWith(`${file}/`) || file.startsWith(`${own}/`)).map((own) => ({ file, name: own.length < file.length ? own : file })))
  if (pairs.length === 0) return { roots: [], reason: "" }
  const held = base === "" ? "" : String(git("ls-tree", "-r", "-z", "--name-only", base, "--", ...new Set(pairs.map(({ file }) => file))).stdout)
  const before = new Set(held.split("\0"))
  const roots = [...new Set(pairs.filter(({ file }) => !before.has(file)).map(({ name }) => name))]
  return { roots, reason: roots.length === 0 ? "" : `; it added a file where ${roots.join(", ")} can't be both a file and a folder` }
}

const listOf = (files) => `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`

// The commit that last changed any of `files`, or text that names no commit when Git can't say.
const lastToChange = (root, files, spawnGit, at) => String(spawnGit("git", ["-C", root, "rev-list", "-1", at, "--", ...files.map(literalPath)], { windowsHide: true, encoding: "utf8", timeout: COMMIT_RETRY_TIMEOUT_MS }).stdout).trim()

// What another commit in this same checkout did to files this save meant to commit, or an empty string for none. `since` is `othersInListing`'s answer, if there is one.
function replacedNote(files, { removing, untracking }, gone, since) {
  const kinds = { back: [], tracked: [], untracked: [], withdrawn: [], undeleted: [], deleted: [], replaced: [] }
  for (const file of files) {
    const outOfGit = since?.untracked.has(file) === true
    kinds[outOfGit && !gone(file) ? "untracked" : since?.withdrawn.has(file) && gone(file) ? "undeleted" : removing.has(file) ? "back" : gone(file) ? "deleted" : untracking.has(file) && !outOfGit ? "tracked" : since?.withdrawn.has(file) ? "withdrawn" : "replaced"].push(file)
  }
  const say = (list, words) => list.length === 0 ? "" : words(listOf(list))
  return [
    textReplaced(kinds.replaced), textDeleted(kinds.deleted),
    say(kinds.back, (names) => `Another commit changed ${names} after this save began, so the deletion you asked for isn't there. If it should still go, delete it once more and save.`),
    say(kinds.tracked, (names) => `Another commit put ${names} back in Git after this save began. If it should still go, take it out of Git again with \`git rm --cached\` and save.`),
    say(kinds.untracked, (names) => `Another commit took ${names} out of Git after this save began, and what you have on disk is still here. If you wanted that, nothing is left to do. If it belongs on the desk, save it again.`),
    say(kinds.withdrawn, (names) => `Another commit put its own text in ${names} after this save began, and a later one took that back, but the text is still on disk here. If your own change there was anything else, it's gone from disk. Unless you wrote exactly that text, restore the file from HEAD before you save it.`),
    say(kinds.undeleted, (names) => `Another commit deleted ${names} after this save began, and a later one put it back, but it's still missing here. If you had text of your own there, it's gone from disk. Unless you deleted it yourself, restore it from HEAD before you save.`),
  ].filter(Boolean).join(" ")
}

function textReplaced(files) {
  if (files.length === 0) return ""
  return `Another commit changed ${listOf(files)} after this save began, and the desk now holds that version. If your change isn't in it, make it again and save.`
}

function textDeleted(files) {
  if (files.length === 0) return ""
  return `Another commit changed ${listOf(files)} after this save began, and the desk no longer has ${files.length === 1 ? "that file" : "those files"}. If you wanted that, nothing is left to do. If you had text there, write it again and save.`
}

function commitNotMade(commit) {
  return { status: commit.status === "unknown" ? "commit_unknown" : "commit_failed", commit }
}

function retrySave(deskRoot, paths, message, reason, { tidy = false, clearsAt } = {}) {
  const route = heldFileRouteFor({ dir: deskRoot, names: paths, message, change: "your changes" })
  if (route.publication_deferred) return commitNotMade(failedCommit(reason, route))
  const after = clearsAt ? new Date(clearsAt).toISOString() : null
  const wait = after ? `A stopped Desk's Git may still be writing. Wait until ${after}. ` : clearsAt === null ? "Wait until index.lock is gone. " : ""
  const advice = "Check the files and save again with only the paths you changed."
  const [look, save] = route.steps
  route.summary = `${reason} ${wait}${advice}`
  look.step = after
    ? `${wait}Check your files on disk, including new files. Git may still show old versions or deletions from before the repair. Don't undo those differences by hand: desk_save finishes the repair before it stages anything.`
    : `${wait}Check the staged and unstaged changes. Read any new files too.`
  const git = (...args) => ["git", "-C", deskRoot, ...args, "--", ...paths]
  look.argv = [git("diff", "--cached"), git("diff"), git("status", "--porcelain", "--untracked-files=all")]
  save.step = "Save again with just your changes. If anyone else has edits in a folder, replace it in paths with the exact files you changed. Leave any file with someone else's edits alone."
  save.arguments = { paths, message, ...(tidy ? { tidy } : {}) }
  const next = after
    ? `After ${after}, call desk_save again with \`paths\`: ${JSON.stringify(paths)}${tidy ? " and \`tidy: true\`" : ""} and the same message. Follow commit.route_around.steps first to leave out other people's edits.`
    : `${wait}${advice} Follow commit.route_around.steps.`
  return { next, status: after ? "nothing_to_commit" : "commit_failed", commit: failedCommit(route.summary, route) }
}

function blockedSave(deskRoot, paths, message, tidy, { reason, clearsAt }) {
  if (clearsAt === undefined) return commitNotMade(notCommitted(deskRoot, paths, message, reason))
  return retrySave(deskRoot, paths, message, reason, { tidy, clearsAt })
}

// A private commit must not take a new sibling, replacement or deletion that
// appeared between git add and the first read of its result. When HEAD moved,
// stagedSince and the comparison with the original HEAD qualify that race.
function checkStaging({ deskRoot, prefix, paths, message, tidy, base, caller, read, left, spawnGit }) {
  const fromDesk = file => path.posix.relative(prefix, file)
  const refused = reason => commitNotMade(notCommitted(deskRoot, paths, message, reason))
  const held = new Set(read.staged.map(change => fromDesk(change.path)))
  const waiting = left.map(fromDesk).filter(file => caller.had.has(file))
  const lost = waiting.filter(file => !held.has(file))
  if (lost.length) {
    const reason = `Another Git process unstaged ${lost.join(", ")} while Desk was saving. Nothing was committed.`
    return lost.every(caller.kept) ? retrySave(deskRoot, paths, message, reason, { tidy }) : refused(reason)
  }
  if (waiting.length) {
    const still = stagedEntries(deskRoot, paths, spawnGit)
    if (tidy || still?.some(change => waiting.includes(fromDesk(change.path))) !== false) {
      return refused(`The staged version of ${waiting.join(", ")} differs from the file on disk after staging. Preserve both versions; Desk committed nothing.`)
    }
  }
  for (const change of read.staged) {
    const file = fromDesk(change.path)
    if (caller.early?.has(file)) continue
    if (!caller.had.has(file) || (change.entry === "" && !caller.removing.has(file) && !caller.untracking.has(file)) ||
        ((change.entry.startsWith("100") || change.entry.startsWith("120000")) && !caller.removing.has(file) && !caller.kept(file))) {
      // A peer may have committed this exact file since the staged read.
      // Leave that race to the commit comparison and its recovery steps.
      const now = headOf(deskRoot, spawnGit)
      if (now !== null && changedBetween(deskRoot, [file], base, now, null, spawnGit)?.length) continue
      return refused(`${file} changed during staging, so the index no longer identifies your edit. Nothing was committed. Compare the staged and working copies before changing either.`)
    }
  }
  return null
}

// A retry must be admitted on the same desk. Most files are now saved by path;
// a Crew member can only save _shared through files, guarded against a later edit.
function keepSaveContext(answer, retry, { input, person, statusContext, deskRoot }) {
  const route = answer.commit.route_around
  const desk = statusContext?.desk ?? input.desk
  if (desk !== undefined) retry.desk = desk
  if (input.tidy === true) retry.tidy = true
  const files = input.files === undefined ? [] : filesInput(input.files)
  if (person && !input.content_home) {
    const selected = new Set(retry.paths.map(name => path.posix.normalize(name)))
    const shared = files.filter(file => path.posix.normalize(file.path).startsWith("_shared/") && selected.has(path.posix.normalize(file.path)))
    if (shared.length) {
      retry.files = shared.map(({ path, content }) => ({ path, content, expected_hash: createHash("sha256").update(content).digest("hex") }))
      retry.paths = retry.paths.filter(name => !shared.some(file => path.posix.normalize(file.path) === path.posix.normalize(name)))
    }
  }
  if (input.content_home) {
    retry.content_home = input.content_home
    if (input.content_home.purpose === "mixed") {
      // Git can sort or omit unchanged paths. Keep repeated declarations distinct.
      const remaining = new Map(retry.paths.map((name, i) => [`paths/${i}`, path.resolve(deskRoot, name)]))
      const paths = input.paths === undefined ? [] : pathsInput(input.paths)
      const subjects = new Map()
      for (const [id, name] of [...files.map((file, i) => [`files/${i}/content`, file.path]), ...paths.map((name, i) => [`paths/${i}`, name])]) {
        const found = [...remaining].find(([, target]) => target === path.resolve(deskRoot, name))
        if (!found) continue
        subjects.set(id, found[0])
        remaining.delete(found[0])
      }
      const sections = input.content_home.sections.flatMap(section => {
        const subject = subjects.get(section.subject)
        return subject ? [{ ...section, subject }] : []
      })
      retry.content_home = { ...input.content_home, sections }
    }
  }
  if (!retry.paths.length) delete retry.paths
  if (desk || retry.files || input.content_home) answer.next = `${route.summary} Use the desk_save arguments in commit.route_around.steps.`
}

export async function desk_save(args) {
  const { unwritten, ...result } = await saveDesk(args)
  const answer = withNext(result)
  const retry = answer.commit?.route_around?.steps.find(step => step.tool === "desk_save")
  if (retry) {
    if (unwritten) {
      retry.arguments = { ...args.input, desk: args.statusContext?.desk ?? args.input.desk }
      retry.step = "Save again with the original arguments only if the files haven't changed."
      answer.next = "No files were written. Once the lock is gone, check the files and save again with the original arguments in commit.route_around.steps."
    } else if (args.person && args.input.content_home && args.input.files && filesInput(args.input.files).some(file => path.posix.normalize(file.path).startsWith("_shared/"))) {
      return withNext(commitNotMade(notCommitted(args.deskRoot, retry.arguments.paths, args.input.message, "The shared file is on disk, but this desk's content policy requires a clean target. Preserve it and report the uncommitted change.")))
    } else keepSaveContext(answer, retry.arguments, args)
  }
  const files = Array.isArray(args.input?.files) ? args.input.files : []
  const scratch = scratchPathWarning(files.map((file) => file?.content), "These files")
  const out = scratch === undefined ? answer : { ...answer, scratch_paths: scratch }
  if (out.status !== "committed") return out
  // A file saved under a `handoffs/` folder is how work passes to another session: it is named by its repository URL, never by a local path.
  const named = [...files.map((file) => file?.path), ...(Array.isArray(args.input?.paths) ? args.input.paths : [])].filter((rel) => typeof rel === "string" && isHandoffPath(rel))
  const references = named.flatMap((rel) => {
    const url = handoffReference(args.deskRoot, rel, args.spawnGit ?? spawnSync)
    return url === undefined ? [] : [{ path: rel, url }]
  })
  return references.length === 0 ? out : { ...out, handoff_references: references, handoff_note: "Give the next session these URLs, never a path in a session folder or the temp folder; each resolves once the push lands." }
}

// A path another desk on this machine owns is refused before anything is written or reported as "nothing to commit": a session
// bound to one desk must not silently drop a save meant for the other.
function misdirectedPath(deskRoot, relativePath) {
  const absolute = path.resolve(deskRoot, relativePath)
  const owner = isPathContained(path.resolve(deskRoot), absolute)
    ? otherDeskOwning(deskRoot, path.relative(deskRoot, absolute))
    : otherDeskContaining(deskRoot, absolute)
  if (owner === null) return
  const inOwner = isPathContained(owner.root, absolute) ? path.relative(owner.root, absolute) : relativePath
  const code = "desk_save_path_belongs_to_another_desk"
  throw Object.assign(new Error(deskFailure({
    code,
    thing: "desk_save: path",
    probably: `${relativePath} belongs to the ${owner.name} desk at ${owner.root}, not the selected desk at ${path.resolve(deskRoot)}; nothing was written or committed`,
    look: "check `machine_desks` in desk_status",
    keepWorking: "save paths in the selected desk separately",
    fix: `if the other desk is registered on this machine, call desk_save with \`desk\` set to ${JSON.stringify(owner.root)} and the relative path ${inOwner}; otherwise start a session with --root ${owner.root} and save ${inOwner} there`,
  })), { code, owner_desk: owner.root })
}

// A registered desk can itself contain another desk. A directory save must not sweep it into the parent's commit.
function checkNestedDesks(deskRoot, env, paths) {
  const root = canonicalPath(deskRoot)
  const nested = readMachineDesks({ homeDir: env.HOME, env, machineOnly: true })
    .map(desk => canonicalPath(desk.path))
    .filter(folder => path.relative(root, folder) !== "" && isPathContained(root, folder))
  if (!nested.length) return
  const overlaps = target => nested.some(folder => isPathContained(folder, target) || isPathContained(target, folder))
  for (const relativePath of paths) {
    // Git patterns can reach any descendant of their fixed directory prefix.
    const pattern = relativePath.search(PATHSPEC_SPECIAL)
    const prefix = pattern < 0 ? relativePath : relativePath.slice(0, relativePath.lastIndexOf("/", pattern) + 1)
    const absolute = path.resolve(root, prefix)
    const resolved = existsSync(absolute) ? realpathSync.native(absolute) : inspectTarget(absolute).resolved
    if (overlaps(absolute) || overlaps(resolved)) {
      throw Object.assign(new Error(`desk_save: Give exact paths outside nested desks or select the nested desk with \`desk\`: ${relativePath} could include another registered desk. Nothing was saved.`), { code: "desk_save_nested_desk" })
    }
  }
}

async function saveDesk({ deskRoot, input, person = null, search = null, env = process.env, spawnGit = spawnSync, schedulePush = schedulePushDefault }) {
  const values = input ?? {}
  if (values.paths === undefined && values.files === undefined) {
    throw Object.assign(new Error("desk_save: pass `paths` (a non-empty array of path strings), `files`, or both"), { code: "desk_save_pass_paths_a_non_empty" })
  }
  const paths = values.paths === undefined ? [] : [...pathsInput(values.paths)]
  const files = values.files === undefined ? [] : filesInput(values.files)
  const { message } = values
  if (!message || typeof message !== "string") {
    throw Object.assign(new Error("desk_save: Pass `message` as a string: `message` is required (string)"), { code: "desk_save_message_is_required_string" })
  }

  const tidy = values.tidy === true
  if (tidy && files.length > 0) {
    throw Object.assign(new Error("desk_save: Pass only `paths` with tidy: true: `files` cannot be combined with tidy: true; a tidy commits moves already staged, so pass only `paths`"), { code: "desk_save_true_files_cannot_be_combined" })
  }
  const effectiveRoot = path.resolve(personPrefix(deskRoot, person))
  const targets = [...new Set([...paths, ...files.map((file) => file.path)])]
  for (const relativePath of targets) misdirectedPath(deskRoot, relativePath)
  for (const relativePath of paths) {
    const absolute = path.resolve(deskRoot, relativePath)
    if (!isPathContained(effectiveRoot, absolute)) {
      throw Object.assign(new Error(`desk_save: Pass only paths inside the write prefix: \`paths\` includes a path outside the resolved write prefix: ${relativePath}`), { code: "desk_save_paths_includes_a_path_outside" })
    }
  }
  // Read before anything else of the desk's: a commit another session makes from here on is one this save must not undo.
  const base = headOf(deskRoot, spawnGit)
  const checked = files.length > 0 ? await checkFiles(deskRoot, person, effectiveRoot, files, values, spawnGit) : []
  const expectedRevision = parseExpectedRevision({ tool: "desk_save", expectedHash: values.expected_hash, expectedMtime: values.expected_mtime })
  checkNestedDesks(deskRoot, env, targets)
  if (expectedRevision.hash !== undefined || expectedRevision.mtime_ms !== undefined) {
    if (targets.length !== 1) {
      throw Object.assign(new Error("desk_save: Pass top-level `expected_hash` or `expected_mtime` with a single target path, or set them per entry in `files`: multiple paths cannot share one expected revision, so nothing was written or committed."), { code: "desk_save_expected_revision_single_path" })
    }
    assertExpectedRevision({
      tool: "desk_save",
      target: targets[0],
      expected: expectedRevision,
      actual: await fileRevision(path.resolve(deskRoot, targets[0])),
    })
  }
  for (let i = 0; i < files.length; i += 1) {
    const entryExpected = parseExpectedRevision({
      tool: "desk_save",
      expectedHash: files[i].expected_hash,
      expectedMtime: files[i].expected_mtime,
    })
    if (entryExpected.hash !== undefined || entryExpected.mtime_ms !== undefined) {
      assertExpectedRevision({
        tool: "desk_save",
        target: files[i].path,
        expected: entryExpected,
        actual: await fileRevision(checked[i].absolute),
      })
    }
  }
  const contentAdmission = admitContent({
    deskRoot,
    tool: "desk_save",
    declaration: values.content_home,
    subjects: () => {
      const subjects = files.map((file, i) => ({ id: `files/${i}/content`, content: file.content }))
      const supplied = new Set(files.map((file) => path.resolve(deskRoot, file.path)))
      for (const [i, relativePath] of paths.entries()) {
        if (PATHSPEC_SPECIAL.test(relativePath)) throw Object.assign(new Error("desk_save: content_home_unresolved: use exact file paths with forward slashes, not Git patterns or magic; nothing was written or committed"), { code: "desk_save_use_exact_file_paths_with" })
        const absolute = path.resolve(deskRoot, relativePath)
        if (supplied.has(absolute)) continue
        const entry = lstatSync(absolute, { throwIfNoEntry: false })
        if (entry?.isDirectory()) throw Object.assign(new Error("desk_save: content_home_unresolved: use exact file paths so every committed subject has a declared purpose; nothing was written or committed"), { code: "desk_save_use_exact_file_paths_so" })
        let content = Buffer.alloc(0)
        if (entry !== undefined) {
          if (!isPathContained(realpathSync.native(effectiveRoot), realpathSync.native(path.dirname(absolute)))) {
            throw Object.assign(new Error("desk_save: Pass a path inside the write prefix: content_home_unresolved: a path leads outside the write prefix; nothing was written or committed"), { code: "desk_save_content_home_unresolved_a_path" })
          }
          content = entry.isSymbolicLink() ? Buffer.from(readlinkSync(absolute), "utf8") : readFileSync(absolute)
        }
        subjects.push({ id: `paths/${i}`, content })
      }
      return subjects
    },
  })
  for (const { absolute } of checked) assertCleanContentTarget(deskRoot, path.relative(deskRoot, absolute), contentAdmission, "desk_save")
  paths.push(...files.map((file) => file.path).filter((p) => !paths.includes(p)))

  const repository = gitRepositoryState(deskRoot, spawnGit)
  if (repository.state !== "git") {
    if (checked.length) await writeFiles(checked, deskRoot, search)
    if (repository.state === "unreadable") {
      const answer = { status: "commit_failed", commit: notCommitted(deskRoot, paths, message, repository.reason) }
      if (contentAdmission !== null) answer.content_admission = contentAdmission
      return answer
    }
    return { status: "nothing_to_commit" }
  }

  const blocked = saveIndexRefusal(deskRoot, spawnGit)
  if (blocked && contentAdmission && checked.some(file => file.before !== undefined)) {
    // A shared file requires files, and a declared write requires a clean
    // target. Writing it now would make the authorized retry inadmissible.
    return { ...blockedSave(deskRoot, paths, message, tidy, blocked), unwritten: true }
  }
  if (!tidy) {
    assertNoCardConflict(deskRoot, paths, spawnGit)
    if (checked.length) await writeFiles(checked, deskRoot, search)
  }
  // Even a fully staged save or tidy can commit through a private index without ever running git add.
  if (blocked) return blockedSave(deskRoot, paths, message, tidy, blocked)
  const previous = base && checkedBase(deskRoot, base, spawnGit)
  if (base && previous === null) return unknownPeer(deskRoot, paths)
  if (tidy) {
    const { replaced = "", stale = null, inHead, ...result } = commitTidy({ deskRoot, paths, message, base, previous, spawnGit })
    if (result.status === "committed") Object.assign(result, deskPushReceipt({ root: deskRoot, env, spawnGit, schedulePush, ...commitWords(inHead) }))
    if (replaced !== "") result.desk_note = result.desk_note ? `${result.desk_note} ${replaced}` : replaced
    if (contentAdmission !== null) result.content_admission = contentAdmission
    return withOutOfDate(result, stale)
  }

  // Hosted Desk's clone leaves evidence files out, and Git there passes over one that comes back (hosted/src/clone.js) until told. Git refuses a file it does not hold yet, which needs no telling.
  if (isHosted(env)) for (const file of checked.filter((each) => each.created)) spawnGit("git", ["-C", deskRoot, "update-index", "--no-skip-worktree", "--", file.relativePath], { windowsHide: true, encoding: "utf8", timeout: COMMIT_RETRY_TIMEOUT_MS })

  // An exclusion (`:!notes/b.md`) narrows every other path, so Git always reads it together with them: on its own it means every other file on the desk.
  const excluded = paths.filter((p) => EXCLUSION.test(p))
  const included = paths.filter((p) => !excluded.includes(p))
  if (included.length === 0) included.push(".")
  const unread = (reason = "git could not list the staged changes: its call failed or was cut off") => ({ status: "nothing_to_commit", commit: notCommitted(deskRoot, paths, message, reason) })
  const prefix = repositoryPrefix(deskRoot, spawnGit)
  if (base === null) return unread("git could not read HEAD")
  if (prefix === null) return unread("git could not place the desk in its repository: its `rev-parse` call failed or was cut off")
  const listing = [...included, ...excluded]
  const waiting = unstagedFiles(deskRoot, prefix, listing, spawnGit)
  const stagedBefore = stagedEntries(deskRoot, listing, spawnGit)
  if (waiting === null) return unread("git could not list the files to stage: its call failed or was cut off")
  if (stagedBefore === null) return unread()
  const { begun, had, removing, untracking, kept, early } = callersChanges({ root: deskRoot, prefix, base, listing, waiting, staged: stagedBefore, spawnGit })
  if (begun === null) return unread()
  if (previous !== base) {
    const named = new Set(included.map((name) => path.posix.normalize(name)).filter((name) => !entryOnDisk(path.join(deskRoot, name))?.isDirectory()))
    const implicit = had.filter(file => !named.has(file))
    if (implicit.length) {
      const behind = behindSinceSave(deskRoot, previous, listing, kept, spawnGit)
      if (behind) return behind
    }
  }
  const ours = new Set([...waiting, ...stagedBefore.map((change) => change.path)])
  // Only the listed paths that hold unstaged work are staged: the old side of a `git rm` or `git mv` is neither on disk nor in
  // the index, and `git add` refuses the whole call for one such path.
  const waits = (p) => hasUnstagedWork(deskRoot, [p, ...excluded], spawnGit)
  let unstaged = included.filter(waits)
  const fromDesk = (file) => path.posix.relative(prefix, file)
  const supplied = new Map(checked.map(({ absolute, content }) => [path.relative(deskRoot, absolute).split(path.sep).join("/"), content]))
  const oursHere = new Set([...had, ...supplied.keys()])
  const gone = (file) => entryOnDisk(path.join(deskRoot, file)) === undefined
  const caller = { sure: begun === base, begun, early, kept, had: oursHere, untracking, removing: new Set(removing.filter((file) => !supplied.has(file))) }
  for (let first = true; unstaged.length > 0; first = false) {
    let specs = [...unstaged, ...excluded]
    // `git add` refuses an exclusion that names an ignored file, so a save with exclusions stages the files they leave.
    if (excluded.length > 0) {
      const files = unstagedFiles(deskRoot, prefix, specs, spawnGit)
      if (files === null) return unread("git could not list the files to stage: its call failed or was cut off")
      const exact = files.map((file) => literalPath(fromDesk(file)))
      if (fitsCommandLine(exact)) specs = exact
    }
    const result = specs.length === 0 ? { ok: true } : stagePaths(deskRoot, specs, spawnGit, undefined, { all: true })
    if (result.ok) break
    // `git add` refuses a file another session's commit has just taken off the disk.
    const missing = [...oursHere].filter(gone)
    const now = missing.length === 0 ? base : headOf(deskRoot, spawnGit)
    const theirs = now === null ? null : changedBetween(deskRoot, missing, base, now, null, spawnGit)
    if (theirs?.length > 0) {
      const done = othersInListing({ root: deskRoot, base, now, listing, staged: new Map(), ...caller, spawnGit })?.done
      // The other session committed the very deletion asked for here, so only the rest is left to stage.
      if (first && theirs.every((file) => done?.has(file))) {
        unstaged = included.filter(waits)
        continue
      }
      return commitNotMade(overtaken({ root: deskRoot, theirs, base, now, moves: [], staged: new Map(), listing, ...caller, supplied, spawnGit }))
    }
    if (result.clearsAt !== undefined) return retrySave(deskRoot, paths, message, result.stderr, result)
    return unread(result.stderr)
  }
  // Read once, after staging. The move check, the answer, the commit and publication all use this list, so they can't disagree about what is saved.
  const read = stagedSince(deskRoot, listing, base, spawnGit)
  if (read === null) return headOf(deskRoot, spawnGit) === base ? unread() : unknownPeer(deskRoot, had)
  const { staged, everything } = read
  const saved = new Set(staged.map((change) => change.path))
  // A file that waited or was staged when the save began, and waits now, was unstaged by another Git process: saving the rest would read as saving it too.
  const left = unstagedFiles(deskRoot, prefix, listing, spawnGit, { submodules: false })
  if (left === null) return headOf(deskRoot, spawnGit) === base ? unread("git could not list the files to stage: its call failed or was cut off") : unknownPeer(deskRoot, had)
  const unsettled = left.filter(file => ours.has(file))
  const beaten = ({ theirs, now }) => commitNotMade(overtaken({ root: deskRoot, theirs, base, now, listing, ...caller, supplied, spawnGit,
    moves: everything.map((change) => ({ paths: change.paths.map(fromDesk) })), staged: new Map(staged.map((change) => [fromDesk(change.path), change.entry])) }))
  // Another commit can leave this index holding its version, or overwrite the text just written here. Saving again as asked would then undo it or lose this caller's text.
  const replacedFiles = staged.filter(change => change.entry.startsWith("100")).map(change => fromDesk(change.path)).filter(file => caller.had.has(file) && !kept(file))
  const overwritten = [...unsettled.map(fromDesk), ...replacedFiles, ...[...supplied].filter(([file, content]) => !(existsSync(path.join(deskRoot, file)) && readFileSync(path.join(deskRoot, file)).equals(Buffer.from(content, "utf8")))).map(([file]) => file)]
  if (overwritten.length > 0) {
    const now = headOf(deskRoot, spawnGit)
    const theirs = now === null ? null : changedBetween(deskRoot, overwritten, base, now, null, spawnGit)
    if (theirs === null) return unread("the Git call that lists what other commits changed while Desk was saving failed or was cut off")
    if (theirs.length > 0) return beaten({ theirs, now })
  }
  const conflict = checkStaging({ deskRoot, prefix, paths, message, tidy, base, caller, read, left, spawnGit })
  if (conflict) return conflict
  // A staged move committed by one side only keeps both files (the new path listed) or deletes the file on the remote while its
  // content stays staged here (the old path listed), so both paths must be listed, as a tidy requires.
  for (const change of everything) {
    const missing = change.paths.filter((p) => !saved.has(p))
    if (change.paths.length === 2 && missing.length === 1) {
      const other = fromDesk(missing[0])
      throw Object.assign(new Error(other.startsWith("../")
        ? `desk_save: Commit this move with git: its other side, ${missing[0]}, is outside this desk`
        : `desk_save: add ${other} to \`paths\`: a move is committed with both its old and its new path`), { code: "desk_save_a_move_is_committed_with_2" })
    }
  }
  const peer = peerSnapshot({ root: deskRoot, prefix, base, listing, read, caller, had, before: stagedBefore, waiting, spawnGit })
  if (peer === null) return unknownPeer(deskRoot, had)
  const { now, since, credited, conflicts } = peer
  if (conflicts.length && (staged.length || credited.length)) return beaten({ theirs: conflicts, now })
  const pending = staged.filter((change) => !credited.some((entry) => entry.path === change.path))
  const saving = [...pending, ...credited]
  const savedFiles = saving.map((change) => fromDesk(change.path))
  const listed = included.map((p) => path.relative(deskRoot, path.resolve(deskRoot, p)).split(path.sep).join("/"))
  const covered = (p, rel) => rel === "" || p === rel || p.startsWith(`${rel}/`)
  // A listed path with no change and no staged change (an ignored generated file, say) is not known to Git, and `git commit -- <it>`
  // would refuse the whole commit with a pathspec error; it is left out and named in the answer: `unchanged_paths` for a tracked file
  // already holding these bytes, `unsaved_paths` for one Git never holds (ignored, or not in Git), whose bytes are not protected.
  const changed = savedFiles.length === 0 ? [] : included.filter((p, i) => unstaged.includes(p) || savedFiles.some((file) => covered(file, listed[i])) ||
    (PATHSPEC_SPECIAL.test(p) && stagedEntries(deskRoot, [p, ...excluded], spawnGit, base || emptyTree(deskRoot, spawnGit))?.length !== 0))
  // Nothing to commit at any of these paths: most often a path that was never actually written.
  // Another session's commit in this same checkout can also have replaced the caller's text on disk, which would otherwise read as already saved.
  const settled = (read.against === undefined ? [] : stagedEntries(deskRoot, listing, spawnGit, read.against) ?? []).map((change) => change.path)
    .filter((file) => !saved.has(file) && !supplied.has(fromDesk(file)) && (changed.length === 0 || begun !== base || ours.has(file))).map(fromDesk)
  const replaced = replacedNote([...new Set([...settled.filter((file) => !since?.done.has(file)), ...(since?.lost ?? []).filter((file) => !savedFiles.includes(file) && !supplied.has(file))])], caller, gone, since)
  const completed = pending.length === 0 && credited.length > 0
  const { unchanged, unsaved } = classifyPaths(deskRoot, included, new Set(changed), spawnGit)
  const unknown = unclassified(deskRoot, paths, message, unsaved)
  if (unknown !== null) return unknown
  if (!completed && changed.length === 0) {
    const answer = { status: "nothing_to_commit" }
    if (unsaved.length > 0) answer.unsaved_paths = unsaved
    const notes = [...(replaced === "" ? [] : [replaced]), ...(unsaved.length > 0 ? [UNSAVED_NOTE] : [])]
    if (notes.length > 0) answer.desk_note = notes.join(" ")
    if (unsaved.length > 0 && unchanged.length > 0) answer.unchanged_paths = unchanged
    return answer
  }
  // A supplied file can look unchanged because a peer committed it. Compare the requested bytes with the actual
  // snapshot, then keep that entry in the branch comparison while committing the rest.
  const extra = unchanged.map((file) => listed[included.indexOf(file)]).filter((file) => supplied.has(file))
  if (extra.length) {
    const entries = treeLines(spawnGit, deskRoot, now, extra.map(literalPath))
    if (entries === null) return unknownPeer(deskRoot, extra)
    const held = new Map(entries.map(detailsAndPath).map(([entry, file]) => [file, entry]))
    for (const file of extra) {
      const blob = git(spawnGit, deskRoot, ["hash-object", "--path", file, "--stdin"], { input: supplied.get(file) })
      if (!blob.ok) return unknownPeer(deskRoot, extra)
      const entry = held.get(file)
      if (!entry?.endsWith(` ${blob.stdout.trim()}`)) return beaten({ theirs: [file], now })
      savedFiles.push(file)
      saving.push({ path: prefix + file, entry })
    }
  }
  const changes = everything.filter((change) => change.paths.some((p) => saved.has(p))).map((change) => ({ ...change, paths: change.paths.map(fromDesk) }))
  const cards = savedCards(deskRoot, changes, spawnGit)
  const committed = completed ? { inHead: true } : commitPaths(deskRoot, [...changed, ...excluded], message, spawnGit, undefined, { keepLocal: true, saves: { files: savedFiles, staged: saving, base, before: stagedBefore, listing, folders: excluded.length > 0 ? [] : listed }, keepNewer: savedFiles.filter(isLiveCardPath) })
  if (committed.blocked) return blockedSave(deskRoot, paths, message, tidy, committed.blocked)
  if (!committed.ok && !committed.inHead) {
    if (committed.overtaken && !committed.landed) return beaten(committed)
    // Text a commit added and a later one took back can be all that's here now, and saving again would bring it back.
    const at = headOf(deskRoot, spawnGit)
    const takenBack = at === base || at === null ? null : othersInListing({ root: deskRoot, base, now: at, listing, staged: new Map(), ...caller, supplied, spawnGit })?.withdrawn
    const theirs = savedFiles.filter((file) => committed.readback === "absent" && takenBack?.has(file))
    if (theirs.length > 0) return beaten({ theirs, now: at })
    if (committed.retrySave) return retrySave(deskRoot, savedFiles, message, committed.stderr)
    // Too many files for one command line were committed by the paths given, so what was captured there can hold unchanged files too.
    if (committed.capture) committed.capture.expected = committed.capture.expected.filter((line) => savedFiles.includes(line.slice(line.indexOf("\t") + 1)))
    const answer = commitNotMade(commitFailure({ root: deskRoot, paths: savedFiles, message, committed }))
    if (answer.commit.retry_queued) {
      if (unchanged.length) answer.unchanged_paths = unchanged
      if (unsaved.length) Object.assign(answer, { partial: true, unsaved_paths: unsaved, desk_note: UNSAVED_NOTE })
    }
    return answer
  }
  // HEAD is read before the push is scheduled, so a push that rebases cannot hand back its own hash.
  const published = committed.published === true
  const receiptFiles = [...new Set([...savedFiles, ...supplied.keys()])]
  const verified = committed.inHead && !completed ? committed.commit ?? committed.capture.before : now
  const deskCommit = headSha(deskRoot, spawnGit, committed.commit ?? (committed.inHead ? lastToChange(deskRoot, receiptFiles, spawnGit, verified) : "HEAD"))
  // A published save leaves this checkout's HEAD where it was.
  const restored = []
  const check = () => outOfDate({ root: deskRoot, base, previous, ...caller, spawnGit, raced: committed.inHead === true, own: committed.commit, restored })
  let stale = committed.inHead ? check() : null
  if (committed.inHead) {
    const changedAgain = checkPeer(deskRoot, receiptFiles, verified, spawnGit, beaten)
    if (changedAgain) return changedAgain
  }
  const answer = { status: "committed", ...deskPushReceipt({ root: deskRoot, env, spawnGit, schedulePush, ...commitWords(committed.inHead), published,
    publishedNote: "Desk published these files to the remote's default branch, so they are already on the remote. Run no git to push them." }) }
  if (!published && !committed.inHead) stale = check()
  if (committed.inHead) answer.desk_note = `${answer.desk_note} ${IN_HEAD_NOTE}`
  else Object.assign(answer, cards)
  if (committed.lockNote) answer.desk_note = `${answer.desk_note} ${committed.lockNote}`
  const skipped = checked.filter((each) => each.hidden).map((each) => each.relativePath)
  if (skipped.length > 0) answer.name_note = `Rename ${skipped.join(", ")} if others in this Crew should find it: desk_search skips the name. It finds names that end in .md and don't hold a word such as "secret" or "private".`
  if (unchanged.length > 0) answer.unchanged_paths = unchanged
  if (unsaved.length > 0) {
    answer.partial = true
    answer.unsaved_paths = unsaved
    answer.desk_note = `${answer.desk_note} ${UNSAVED_NOTE}`
  }
  if (replaced !== "") answer.desk_note = `${answer.desk_note} ${replaced}`
  if (restored.length) answer.desk_note = `${answer.desk_note} ${replacedNote(restored, caller, gone, null)}`
  if (committed.checkout !== undefined) {
    answer.checkout = committed.checkout
    answer.checkout_note = committed.checkout_note
  }
  if (committed.merge_note !== undefined) answer.merge_note = committed.merge_note
  if (committed.branch_note !== undefined) answer.branch_note = committed.branch_note
  if (contentAdmission !== null) answer.content_admission = contentAdmission
  return withOutOfDate(deskCommit === null ? answer : {
    ...answer, ...commitHashAnswer({ env, hash: deskCommit, receipt: answer }),
    ...(published ? { desk_commit_note: "desk_commit identifies the published commit containing these saved paths, not this checkout's HEAD." } : {}),
  }, stale)
}

const IN_HEAD_NOTE = "That commit already held exactly these changes, so this save made none of its own."

const UNSAVED_NOTE = "This save did not commit the paths in unsaved_paths: this checkout's Git does not track them (ignored, or not in Git), so Desk cannot show them on the remote either; verify any you need there. Screenshots and recordings in an evidence/ folder stay out of Git on purpose: link them from the card. To protect anything else, save a copy under a name no ignore rule covers (a .txt suffix, say), or ask the owner to change the ignore rule."

// What the answer says beside a save that changes live task cards: which ones, and which of them now say done without evidence.
// Called with what is staged, before the commit, so a card HEAD already holds as done without evidence isn't named again.
function savedCards(deskRoot, changes, spawnGit) {
  const cards = changes.filter((change) => change.status !== "D" && change.status !== "R100").map((change) => change.paths.at(-1)).filter(isLiveCardPath)
  if (cards.length === 0) return {}
  const unproven = (data) => data?.status === "done" && !data.evidence
  const unread = []
  const bare = []
  for (const card of cards) {
    try {
      const file = path.join(deskRoot, card)
      if (unproven(parseMarkdownText(readFileSync(file, "utf8"), file).data) && !unproven(readCommittedCard(file, spawnGit).data)) bare.push(card)
    } catch {
      unread.push(card)
    }
  }
  const parts = ["Use task_update for the next change to a task card; it also records the change and updates the track's table.", `This save committed ${cards.join(", ")} as written.`]
  if (unread.length > 0) parts.push(`Desk can't read the front matter of ${unread.join(", ")}, so its tools can't use that card until it is fixed.`)
  if (bare.length > 0) {
    const [track, slug] = bare[0].split("/").slice(-3)
    parts.push(`${bare.join(", ")} now says done without evidence. If the work is finished, add it with task_update ${JSON.stringify({ track, slug, frontmatter: { evidence: { kind: "pr", ref: "<pull request URL>" } } })}; the kind can also be commit, ci_run or non_code. If it isn't, call task_update with the status it is really in.`)
  }
  return { card_note: parts.join(" ") }
}

// Staging a card Git holds in conflict would mark it resolved and publish its markers, and Desk couldn't read the card again.
function assertNoCardConflict(deskRoot, paths, spawnGit) {
  const held = spawnGit("git", ["-C", deskRoot, "diff", "--name-only", "--relative", "--diff-filter=U", "-z", "--", ...paths], { env: readOnlyEnv(), windowsHide: true, encoding: "utf8", timeout: 10_000 })
  const card = String(held.stdout).split("\0").find((name) => isLiveCardPath(name))
  if (card !== undefined) throw Object.assign(new Error(`desk_save: Resolve the merge conflict in ${card}, then save again: Git holds the card in conflict, so nothing was committed`), { code: "desk_save_card_in_conflict" })
}

function classifyPaths(deskRoot, paths, changedSet, spawnGit) {
  const normalized = paths.map((p) => ({
    raw: p,
    rel: path.relative(deskRoot, path.resolve(deskRoot, p)).split(path.sep).join("/"),
    isDir: entryOnDisk(path.resolve(deskRoot, p))?.isDirectory() === true,
  }))
  const explicit = new Set(normalized.map((entry) => entry.rel))
  const unchanged = []
  const unsaved = []
  const seenExpanded = new Set()
  const addExpanded = (items) => {
    for (const item of items) {
      const key = item.replace(/\/$/u, "")
      if (explicit.has(key) || seenExpanded.has(key)) continue
      seenExpanded.add(key)
      unsaved.push({ path: item, reason: "ignored" })
    }
  }
  for (const { raw, rel, isDir } of normalized) {
    if (changedSet.has(raw)) {
      if (!isDir) continue
      const ignored = ignoredUnder(deskRoot, rel, spawnGit)
      if (ignored === null) unsaved.push({ path: raw, reason: "unknown" })
      else addExpanded(ignored)
      continue
    }
    const reason = whyNotSaved(deskRoot, rel, spawnGit)
    if (reason === "unknown" || reason === "ignored") {
      unsaved.push({ path: raw, reason })
      continue
    }
    if (isDir) {
      const ignored = ignoredUnder(deskRoot, rel, spawnGit)
      if (ignored === null) {
        unsaved.push({ path: raw, reason: "unknown" })
        continue
      }
      if (ignored.length > 0) {
        addExpanded(ignored)
        continue
      }
    }
    if (reason === null) unchanged.push(raw)
    else unsaved.push({ path: raw, reason })
  }
  return { unchanged, unsaved }
}

// Git could not say whether a path is tracked or ignored. Nothing was committed (this runs before any commit), and the path is neither called saved, unchanged nor unsaved.
function unclassified(deskRoot, paths, message, unsaved) {
  const unknown = unsaved.filter((u) => u.reason === "unknown").map((u) => u.path)
  return unknown.length === 0 ? null : { status: "commit_failed", commit: notCommitted(deskRoot, paths, message, `git could not tell whether ${unknown.join(", ")} is tracked or ignored, so Desk committed nothing and cannot say what was saved; check the Git state and save again`) }
}

// A stage or read failure: nothing was committed, and the route finishes the commit by hand (#623).
function notCommitted(deskRoot, paths, message, reason) {
  const rels = paths.map((p) => path.relative(deskRoot, path.resolve(deskRoot, p)).split(path.sep).join("/") || ".")
  return failedCommit(reason, commitRoute({ root: deskRoot, paths: rels, message, readback: "absent", reason }))
}

// Said in the answer so no agent pushes by hand or reads `desk_pushed: false` as a failure.
const DESK_SAVE_NOTE = "Desk committed these files and is pushing them in the background, so run no git for them."
const commitWords = (inHead) => inHead ? { by: "Another session", note: "Another session committed these files, and Desk is pushing that commit in the background, so run no git for them." } : { note: DESK_SAVE_NOTE }

// The tidy commit. Every path that holds unstaged work is staged here.
// What is committed is what was judged: the index at `paths`, through a temporary index (commitIndexPaths), never the working tree. `_archive/**` is not a live
// card path (isLiveCardPath, like the pre-commit hook), so an archived card is never judged as one.
const TIDY_DIRECTORY_OR_GLOB = /[*?[]/u

function commitTidy({ deskRoot, paths, message, base, previous, spawnGit }) {
  const rels = paths.map((p) => path.relative(deskRoot, path.resolve(deskRoot, p)).split(path.sep).join("/"))
  for (const [i, rel] of rels.entries()) {
    const absolute = path.resolve(deskRoot, rel)
    if (TIDY_DIRECTORY_OR_GLOB.test(rel) || (existsSync(absolute) && statSync(absolute).isDirectory())) {
      throw Object.assign(new Error(`desk_save: Use the file paths of the tidy instead of a folder or pattern: replace ${paths[i]} with the file paths of the tidy (the old and new path of each moved task card, and each file you fixed); tidy: true takes files, never a folder or a pattern`), { code: "desk_save_replace_with_the_file_paths" })
    }
  }
  // A path Git holds in conflict (an unfinished merge, cherry-pick or revert, the tidy's undo included) is never staged: staging it
  // would mark the conflict resolved with its markers in the file. It holds before anything is staged, so the index stays as it was.
  if (hasUnmergedPath(deskRoot, rels, spawnGit)) {
    const conflicted = rels.filter((p) => hasUnmergedPath(deskRoot, [p], spawnGit)).join(", ")
    return { status: "nothing_to_commit", commit: notCommitted(deskRoot, rels, tidyTrailer(message), `Git holds ${conflicted} in conflict, so Desk staged and committed nothing; resolve the conflict, or leave it for the human`) }
  }
  // A merge, cherry-pick, revert or rebase in progress holds the same way, before anything is staged: commitIndexPaths would hold
  // anyway, and staging first would leave this tidy's files in the index for that operation's own commit.
  const operation = operationAnswer(spawnGit, deskRoot)
  if (operation) return { status: "nothing_to_commit", commit: notCommitted(deskRoot, rels, tidyTrailer(message), operation.reason) }
  // Git names a staged file from the repository's top; `paths`, and the answers here, name it from the desk, which can be a folder in it.
  const prefix = repositoryPrefix(deskRoot, spawnGit)
  if (prefix === null) return { status: "nothing_to_commit", commit: notCommitted(deskRoot, rels, tidyTrailer(message), "git could not place the desk in its repository: its `rev-parse` call failed or was cut off") }
  // Only the paths that hold unstaged work are staged. The old side of a move `git mv` already staged is neither on disk nor in the index, and `git add` refuses the whole call for one such path.
  const waits = (p) => hasUnstagedWork(deskRoot, [p], spawnGit)
  let unstaged = rels.filter(waits)
  const before = stagedEntries(deskRoot, rels, spawnGit)
  if (before === null) return { status: "nothing_to_commit", commit: notCommitted(deskRoot, rels, tidyTrailer(message), "git could not list the staged changes: its call failed or was cut off") }
  const waiting = unstaged.map((file) => path.posix.join(prefix, file))
  const began = callersChanges({ root: deskRoot, prefix, base, listing: rels, waiting, staged: before, spawnGit })
  if (began.begun === null) return unknownPeer(deskRoot, rels)
  const gone = (file) => entryOnDisk(path.join(deskRoot, file)) === undefined
  const [begun, ours, removing] = [began.begun, new Set(began.had), new Set(began.removing)]
  const caller = { sure: begun === base, begun, early: began.early, kept: began.kept, untracking: began.untracking, had: ours, removing }
  for (let first = true; unstaged.length > 0; first = false) {
    const staged = stagePaths(deskRoot, unstaged, spawnGit)
    const missing = staged.ok || base === null ? [] : unstaged.filter(gone)
    const now = missing.length === 0 ? base : headOf(deskRoot, spawnGit)
    const theirs = missing.length === 0 || now === null ? null : changedBetween(deskRoot, missing, base, now, null, spawnGit)
    if (theirs?.length > 0) {
      const done = othersInListing({ root: deskRoot, base, now, listing: rels, staged: new Map(), ...caller, spawnGit })?.done
      if (first && theirs.every((file) => done?.has(file))) {
        unstaged = rels.filter(waits)
        continue
      }
      return commitNotMade(overtaken({ root: deskRoot, theirs, base, now, moves: [], staged: new Map(), listing: rels, ...caller, spawnGit }))
    }
    if (staged.ok) break
    if (staged.clearsAt !== undefined) return retrySave(deskRoot, paths, message, staged.stderr, { tidy: true, clearsAt: staged.clearsAt })
    return { status: "nothing_to_commit", commit: notCommitted(deskRoot, rels, tidyTrailer(message), staged.stderr) }
  }
  const listed = new Set(rels)
  if (base === null) return { status: "nothing_to_commit", commit: notCommitted(deskRoot, rels, tidyTrailer(message), "git could not read HEAD") }
  const read = stagedSince(deskRoot, rels, base, spawnGit)
  if (read === null) return headOf(deskRoot, spawnGit) === base ? { status: "nothing_to_commit", commit: notCommitted(deskRoot, rels, tidyTrailer(message), "git could not list the staged changes: its call failed or was cut off") } : unknownPeer(deskRoot, rels)
  const left = unstaged.length ? unstagedFiles(deskRoot, prefix, rels, spawnGit, { submodules: false }) : []
  if (left === null) return headOf(deskRoot, spawnGit) === base ? commitNotMade(notCommitted(deskRoot, paths, message, "Git could not check the tidy after staging. Nothing was committed.")) : unknownPeer(deskRoot, rels)
  const conflict = checkStaging({ deskRoot, prefix, paths, message, tidy: true, base, caller, read, left, spawnGit })
  if (conflict) return conflict
  const fromDesk = (file) => path.posix.relative(prefix, file)
  const peer = peerSnapshot({ root: deskRoot, prefix, base, listing: rels, read, caller, had: began.had, before, waiting, spawnGit })
  if (peer === null) return unknownPeer(deskRoot, began.had)
  const { now, since, credited, conflicts } = peer
  const staged = [...read.staged, ...credited.filter((entry) => !read.staged.some((change) => change.path === entry.path))].map((change) => ({ ...change, path: fromDesk(change.path) }))
  const everything = read.everything.map((change) => ({ ...change, paths: change.paths.map(fromDesk) }))
  for (const change of everything) {
    const missing = change.paths.filter((p) => !listed.has(p))
    if (change.paths.length === 2 && missing.length === 1) {
      throw Object.assign(new Error(missing[0].startsWith("../")
        ? `desk_save: Commit this move with git: its other side, ${path.posix.join(prefix, missing[0])}, is outside this desk`
        : `desk_save: add ${missing[0]} to \`paths\`: a move is committed with both its old and its new path`), { code: "desk_save_a_move_is_committed_with" })
    }
  }
  const changes = everything.filter((change) => change.paths.some((p) => listed.has(p)))
  // A listed file this tidy doesn't change is left out, so another session's commit to it doesn't stop the rest.
  const tidied = new Set(staged.map((change) => change.path))
  const beaten = ({ theirs, now }) => commitNotMade(overtaken({ root: deskRoot, theirs, base, now, listing: rels, ...caller, moves: everything, staged: new Map(staged.map((change) => [change.path, change.entry])), spawnGit }))
  if (conflicts.length) return beaten({ theirs: conflicts, now })
  const replaced = replacedNote((since?.lost ?? []).filter((file) => changes.length === 0 || !tidied.has(file)), caller, gone, since)
  if (changes.length === 0 && credited.length > 0) {
    const stale = outOfDate({ root: deskRoot, base, previous, ...caller, spawnGit, raced: true })
    return checkPeer(deskRoot, [...ours], now, spawnGit, beaten) ?? { status: "committed", inHead: true, replaced: IN_HEAD_NOTE, stale }
  }
  if (changes.length === 0) return { status: "nothing_to_commit", replaced }
  const own = rels.filter((rel) => tidied.has(rel))
  // As first read: read again now, the index can already hold another session's version.
  const entries = staged.filter((change) => change.entry !== "").map((change) => {
    const [mode, sha] = change.entry.split(" ")
    return { mode, sha, stage: "0", path: change.path }
  })
  if (entries.filter((entry) => isLiveCardPath(entry.path)).some((entry) => entry.mode !== "100644" && entry.mode !== "100755")) {
    throw Object.assign(new Error("desk_save: Unstage and restore the card, then pass only the moved cards: a task card in `paths` is not a regular file (a link, for example); unstage and restore it, then pass only the moved cards"), { code: "desk_save_a_task_card_in_paths" })
  }
  const cards = savedCards(deskRoot, changes, spawnGit)
  const committed = commitIndexPaths(deskRoot, own, entries, tidyTrailer(message), spawnGit, undefined, { budgetMs: COMMIT_RETRY_TIMEOUT_MS, head: base, acceptSame: true, checkIndex: true })
  if (committed.blocked) return blockedSave(deskRoot, paths, message, true, committed.blocked)
  if (!committed.ok && committed.overtaken && !committed.landed) return beaten(committed)
  if (!committed.ok && !committed.inHead) return commitNotMade(commitFailure({ root: deskRoot, paths: rels, message: tidyTrailer(message), committed }))
  const restored = []
  const stale = outOfDate({ root: deskRoot, base, previous, ...caller, spawnGit, raced: committed.inHead === true, own: committed.commit, restored })
  if (committed.inHead) {
    const changedAgain = checkPeer(deskRoot, own, committed.commit ?? committed.capture.before, spawnGit, beaten)
    if (changedAgain) return changedAgain
  }
  return { status: "committed", inHead: committed.inHead, ...(committed.inHead ? {} : cards), replaced: [committed.inHead ? IN_HEAD_NOTE : "", replaced, replacedNote(restored, caller, gone, null), committed.lockNote].filter(Boolean).join(" "), stale }
}

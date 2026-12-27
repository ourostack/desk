// Archive a single superseded sibling file inside an active task folder:
// moves `<track>/<slug>/<file>` to `<track>/<slug>/_archive/<file>`, stages and
// commits the move on a Git desk, and refreshes the session's search engine.

import { promises as fs } from "node:fs"
import * as path from "node:path"
import { deskRelativePath, resolveWriteTarget } from "../util/paths.js"
import { commitPaths, indexEntries, isGitRepository, stagePaths } from "../util/git-stage.js"
import { commitFailure, withNext } from "../util/route-around.js"
import { archivedReadersAnswer, archiveMessage } from "./task-archive-due.js"
import { renameWithRetryAsync } from "../util/rename-retry.js"
import { deskPushReceipt } from "../runtime/sync-worker.js"

const PATHSPEC_SPECIAL = /[*?[]|^:/u
const CANONICAL_UNARCHIVABLE = new Set(["task.md", "log.md"])
const ARCHIVE_FILE_NOTE = "Desk committed the archived sibling file and is pushing it in the background, so run no git for it."

function normalizeSiblingFile(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw Object.assign(new Error("task_archive: Pass `file` as a relative file path inside the task folder: `file` must be a non-empty string"), { code: "task_archive_invalid_file" })
  }
  const normalized = raw.replaceAll("\\", "/")
  if (
    normalized.includes("\0") ||
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(raw) ||
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    PATHSPEC_SPECIAL.test(normalized)
  ) {
    throw Object.assign(new Error(`task_archive: Pass \`file\` as a plain relative path inside the task folder: ${JSON.stringify(raw)} is not a valid task file path`), { code: "task_archive_invalid_file" })
  }
  const segments = normalized.split("/")
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw Object.assign(new Error(`task_archive: Pass \`file\` as a plain relative path without "." or ".." segments: ${JSON.stringify(raw)} is not a valid task file path`), { code: "task_archive_invalid_file" })
  }
  if (segments.some((seg) => seg === "_archive" || seg.startsWith("_archive"))) {
    throw Object.assign(new Error(`task_archive: Pass a live file outside the archive folder: ${normalized} is already archived`), { code: "task_archive_already_under_archive" })
  }
  if (CANONICAL_UNARCHIVABLE.has(normalized) || segments.at(-1) === "task.md") {
    throw Object.assign(new Error(`task_archive: Omit \`file\` to archive the whole task instead: ${normalized} is a canonical task file and cannot be archived individually`), { code: "task_archive_canonical_file" })
  }
  return segments
}

async function statNoFollow(filePath) {
  try {
    return await fs.lstat(filePath)
  } catch (error) {
    if (error?.code === "ENOENT") return null
    throw error
  }
}

export async function archiveTaskFile({
  deskRoot,
  track,
  slug,
  file,
  readers,
  evidence,
  outcome,
  person,
  search,
  statusContext,
  env,
  spawnGit,
  schedulePush,
  commitHashAnswer,
  headSha,
}) {
  if (evidence !== undefined || outcome !== undefined) {
    throw Object.assign(new Error("task_archive: Omit `evidence` and `outcome` when passing `file`: archiving one sibling file keeps the task active"), { code: "task_archive_file_with_task_outcome" })
  }
  const fileSegments = normalizeSiblingFile(file)
  const taskDir = await resolveWriteTarget({ deskRoot, person, segments: [track, slug], createPersonRoot: false })
  const taskDirStat = await statNoFollow(taskDir)
  if (!taskDirStat?.isDirectory()) {
    throw Object.assign(new Error(`task_archive: Check the track and slug, then try again: task does not exist at ${deskRelativePath(deskRoot, taskDir)}`), { code: "task_archive_task_does_not_exist_at" })
  }

  const srcFile = await resolveWriteTarget({ deskRoot, person, segments: [track, slug, ...fileSegments], createPersonRoot: false })
  const dstFile = await resolveWriteTarget({ deskRoot, person, segments: [track, slug, "_archive", ...fileSegments], createPersonRoot: false })

  const relOld = deskRelativePath(deskRoot, srcFile)
  const relNew = deskRelativePath(deskRoot, dstFile)
  const srcStat = await statNoFollow(srcFile)
  const dstStat = await statNoFollow(dstFile)

  if (srcStat === null && dstStat !== null) {
    search?.noteChange(relOld)
    search?.noteChange(relNew)
    return { status: "already_archived", from: relOld, to: relNew, path: relNew }
  }
  if (srcStat === null) {
    throw Object.assign(new Error(`task_archive: Check \`file\` inside ${track}/${slug}, then try again: file does not exist at ${relOld}`), { code: "task_archive_file_not_found" })
  }
  if (dstStat !== null) {
    throw Object.assign(new Error(`task_archive: Rename or remove the archived file first: archive destination already exists at ${relNew} while source ${relOld} also exists`), { code: "task_archive_file_destination_exists" })
  }
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw Object.assign(new Error(`task_archive: Pass a regular file inside ${track}/${slug}: ${relOld} is not a regular file`), { code: "task_archive_file_not_regular" })
  }

  const onGit = isGitRepository(deskRoot, spawnGit)
  const trackedEntries = onGit ? indexEntries(deskRoot, [relOld], spawnGit) : null
  const wasTracked = Array.isArray(trackedEntries) && trackedEntries.length > 0

  await fs.mkdir(path.dirname(dstFile), { recursive: true })
  await renameWithRetryAsync(srcFile, dstFile)
  search?.noteChange(relOld)
  search?.noteChange(relNew)

  const note = (more = []) => archivedReadersAnswer([...readers, ...more], { track, slug, from: relOld, to: relNew, file: true })
  if (!onGit) {
    return { status: "archived", from: relOld, to: relNew, path: relNew, ...note() }
  }

  const commitRelPaths = wasTracked ? [relOld, relNew] : [relNew]
  const message = archiveMessage(`task_archive: ${track}/${slug}/${fileSegments.join("/")}`, readers)
  const stateBranch = statusContext.stateBranch
  const staged = stagePaths(deskRoot, commitRelPaths, spawnGit, stateBranch, { all: true })
  if (!staged.ok) {
    return withNext({
      status: "archived",
      from: relOld,
      to: relNew,
      path: relNew,
      commit: commitFailure({ root: deskRoot, paths: commitRelPaths, message, committed: { ok: false, stderr: staged.stderr, readback: "absent" } }),
      ...note(),
    })
  }
  const committed = commitPaths(deskRoot, commitRelPaths, message, spawnGit, stateBranch)
  if (!committed.ok) {
    return withNext({
      status: "archived",
      from: relOld,
      to: relNew,
      path: relNew,
      commit: commitFailure({ root: deskRoot, paths: commitRelPaths, message, committed }),
      ...note(),
    })
  }

  // desk_commit is the committed id, never HEAD, which a branch switch could move; a commit whose id is unknown (the archive move keeps
  // the plain route) quotes no hash. Recovery reads this operation's success from the HEAD move itself, not from desk_commit (#3460).
  const published = committed.published === true
  // A known id that cannot be shortened keeps its full form rather than being dropped (#3460); recovery still reads this operation's success from the HEAD move.
  const deskCommit = committed.commit ? (headSha(deskRoot, spawnGit, committed.commit) ?? committed.commit) : null
  const answer = { status: "archived", from: relOld, to: relNew, path: relNew,
    ...deskPushReceipt({ root: deskRoot, env, spawnGit, schedulePush, note: ARCHIVE_FILE_NOTE, published,
      publishedNote: "Desk published the archived sibling file to the remote's default branch, so it is already on the remote. Run no git to push it." }) }
  Object.assign(answer, note(committed.readers))
  return deskCommit === null ? answer : { ...answer, ...commitHashAnswer({ env, hash: deskCommit, receipt: answer }) }
}

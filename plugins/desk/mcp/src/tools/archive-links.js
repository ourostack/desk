// Plans the Markdown link rewrites a task_archive move needs, before the folder moves, and applies them afterwards. A file that cannot be
// checked or rewritten is reported in the `links` report; it never stops the archive.
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { movePathSpans, movedTargets, rewriteForMove } from "../util/archive-links.js"
import { git } from "../util/cas-commit.js"
import { isGitRepository } from "../util/git-stage.js"
import { planCitationRewrites, rewriteCitations } from "../util/citations.js"
import { setTaskArchiveLinks, setTaskState } from "./track-row.js"

const SKIP_DIRS = new Set(["node_modules", ".git", ".state", "_cache", "_worktrees"])
const MAX_EXAMPLES = 5
const MAX_FIELD = 512
const posixPath = (file) => file.split(path.sep).join("/")
const deskPath = (root, file) => posixPath(path.relative(root, file))
const under = (target, prefix) => target === prefix || target.startsWith(`${prefix}/`)
const NOT_UTF8 = "the file is not UTF-8 text, so its links were not checked"
const unsureNote = (why) => `${why}, so Desk can't tell whether its links are already up to date; check them by hand`

async function markdownFiles(dir, out = []) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await markdownFiles(file, out)
    } else if (entry.isFile() && entry.name.endsWith(".md")) out.push(file)
  }
  return out
}

// The text only when its bytes survive a UTF-8 round trip, so a rewrite can never change another byte.
export function utf8Text(buffer) {
  const text = buffer.toString("utf8")
  return Buffer.from(text, "utf8").equals(buffer) ? text : null
}

function gitHasOutsideEdits(root, rel, spawnGit) {
  if (!isGitRepository(root, spawnGit)) return false
  return [
    ["diff", "--name-only", "--", rel],
    ["diff", "--cached", "--name-only", "--", rel],
    ["ls-files", "--others", "--exclude-standard", "--", rel],
  ].some((args) => {
    const answer = spawnGit("git", ["-C", root, ...args], { windowsHide: true, encoding: "utf8", timeout: 10000 })
    return answer.status !== 0 || String(answer.stdout).trim() !== ""
  })
}

function noteMiss(state, entry) {
  state.not_rewritten_count++
  if (state.not_rewritten.length < MAX_EXAMPLES) state.not_rewritten.push(entry)
}

/**
 * The two texts an archive can have made of the track card `text`: `row` has only the Tasks table's link moved, `full` every link into the task.
 * Each is null when it changes nothing. An archive writes `full`, or `row` for a card that isn't UTF-8.
 */
export function archivedTrackTexts({ text, slug, effectiveRoot, trackFile, srcDir, archiveDir }) {
  const row = setTaskArchiveLinks(text, slug)
  const full = rewriteForMove({
    text: row ?? text, filePath: deskPath(effectiveRoot, trackFile),
    sourcePrefix: deskPath(effectiveRoot, srcDir), destinationPrefix: deskPath(effectiveRoot, archiveDir),
  }).text
  return { row, full: full === text ? null : full }
}

/** The text an archive leaves in the desk file `rel` that held `text`: Markdown links, or the task paths a JSON record cites. */
function archivedText({ text, rel, effectiveRoot, srcDir, archiveDir }) {
  const sourcePrefix = deskPath(effectiveRoot, srcDir), destinationPrefix = deskPath(effectiveRoot, archiveDir)
  return rel.endsWith(".md") ? rewriteForMove({ text, filePath: rel, sourcePrefix, destinationPrefix }).text
    : rewriteCitations(text, sourcePrefix, destinationPrefix).text
}

// The files outside the archive that differ from HEAD in a line naming the task, on disk or (`--cached`) in the index.
function changedLinks({ physicalRoot, head, scope, spawnGit }, slug, skip, cached = []) {
  const name = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const changed = git(spawnGit, physicalRoot, [
    "diff", ...cached, "--relative", "--no-renames", "--no-ext-diff", "--no-textconv", "--diff-filter=M", "--name-only", "-z",
    `-G(^|[/("<])${name}(/|[?#)">\`[:space:]]|$)`, head, "--", "*.md", "_shared/*.json", "pages/*.json",
    ...scope.map(key => `:(exclude,top,literal)${key}`),
    ...skip.map(file => `:(exclude,literal)${file}`),
    ...[...SKIP_DIRS].map(dir => `:(exclude,glob)**/${dir}/**`),
  ])
  return changed.ok ? { files: changed.stdout.split("\0").filter(Boolean) } : { files: [], error: changed.stderr }
}

/**
 * The link report for the files outside the archive, once the interruption has lost the plan that rewrote them. `wrote` names the files Desk recorded writing.
 * `adopt(file, archived)` takes a file that holds exactly what was recorded into the commit (true), leaves any other alone (false), or finds nothing unfinished in it (null).
 * `left` lists every file left alone, so the retry's own link update leaves it alone too.
 */
export async function recoverLinkedFiles(git, { effectiveRoot, srcDir, archiveDir, staged, wrote }, adopt) {
  const left = []
  const state = { rewritten: [], not_rewritten: [], not_rewritten_count: 0, left }
  const slug = path.basename(srcDir)
  const unchecked = error => noteMiss(state, { file: ".", reason: `Asked for the changed files that link to ${slug}, Git answered: ${error}. Run git diff and git diff --cached to check for unfinished link updates.` })
  const changed = changedLinks(git, slug, [deskPath(effectiveRoot, path.join(path.dirname(srcDir), "track.md"))])
  if (changed.error !== undefined) unchecked(changed.error)
  for (const file of new Set([...wrote, ...changed.files])) {
    const adopted = await adopt(file, text => archivedText({ text, rel: file, effectiveRoot, srcDir, archiveDir }))
    if (adopted) state.rewritten.push(file)
    else if (adopted === false) {
      left.push(file)
      noteMiss(state, { file, reason: `The recovered move left this file alone because someone else has changed it. Check its links to ${slug}; git diff and git diff --cached show any changes not yet committed.` })
    }
  }
  if (!staged || changed.error !== undefined) return state
  const index = changedLinks(git, slug, left, ["--cached"])
  /* istanbul ignore next -- defensive: Git answered the same read a moment ago. */
  if (index.error !== undefined) unchecked(index.error)
  else for (const file of index.files)
    noteMiss(state, { file, reason: `The recovered move leaves this file's staged changes in place. Run git diff --cached to check its links to ${slug} before publishing them.` })
  return state
}

function noteUnresolved(state, file, unresolved) {
  for (const miss of unresolved) noteMiss(state, { file, destination: miss.destination, reason: miss.reason })
}

// A single Markdown destination or Git error can be longer than the host's whole reply limit.
function example(entry, display) {
  const fields = { ...entry, file: display(entry.file) }
  for (const [key, value] of Object.entries(fields))
    if (value?.length > MAX_FIELD) fields[key] = `${value.slice(0, MAX_FIELD)}…`
  return fields
}

/** The `links` field of an archive result, with paths as `display(rel)` names them; null when nothing was found. */
export function linksReport(state, display) {
  if (!state.rewritten.length && !state.not_rewritten.length) return null
  return {
    rewritten: state.rewritten.map(display),
    not_rewritten_count: state.not_rewritten_count,
    not_rewritten: state.not_rewritten.map((entry) => example(entry, display)),
  }
}

/* istanbul ignore next -- defensive: the desk cannot be listed (an unreadable folder); the archive goes ahead and the report says so. */
function planFailed(state, label, error, trackPlan) {
  noteMiss(state, { file: label, reason: `links were not checked: ${error.message}` })
  return { plan: null, state, trackPlan }
}

async function composeTrackLinks({ plan, trackPlan, trackFile, trackRel, trackText, effectiveRoot, spawnGit }) {
  const state = plan.state
  const linked = rewriteForMove({
    text: trackPlan ? trackPlan.after : trackText, filePath: trackRel,
    sourcePrefix: plan.sourcePrefix, destinationPrefix: plan.destinationPrefix,
  })
  noteUnresolved(state, trackRel, linked.unresolved)
  if (linked.rewritten === 0) return trackPlan
  if (gitHasOutsideEdits(effectiveRoot, trackRel, spawnGit)) {
    noteMiss(state, { file: trackRel, reason: "the track card has unstaged, staged or untracked changes, so another session may be editing it; its links were left as they were" })
    return trackPlan
  }
  state.rewritten.push(trackRel)
  return { file: trackFile, before: trackPlan ? trackPlan.before : trackText, after: linked.text }
}

/**
 * The track update for a retry, planned as the archive itself plans it, so a card with outside edits keeps its links. Returns `{ state, trackPlan }`.
 * Like the archive, it leaves a linked or missing card alone.
 */
export async function planRetryTrackLinks({ effectiveRoot, srcDir, archiveDir, trackFile, trackPlan, spawnGit }) {
  const state = { rewritten: [], not_rewritten: [], not_rewritten_count: 0 }
  const stat = await fs.lstat(trackFile).catch(() => null)
  const trackText = stat?.isFile() ? utf8Text(await fs.readFile(trackFile)) : null
  if (trackText === null) return { state, trackPlan }
  const plan = { state, sourcePrefix: deskPath(effectiveRoot, srcDir), destinationPrefix: deskPath(effectiveRoot, archiveDir) }
  return { state, trackPlan: await composeTrackLinks({ plan, trackPlan, trackFile, trackRel: deskPath(effectiveRoot, trackFile), trackText, effectiveRoot, spawnGit }) }
}

/** The link report of a retry: what its plan found, corrected when the recovery left the card alone, plus the links in other files. */
export function retryLinkState({ state, trackLeft, linkedFiles, effectiveRoot, trackFile }) {
  if (trackLeft) {
    const trackRel = deskPath(effectiveRoot, trackFile)
    state.rewritten = []
    if (!state.not_rewritten.some(miss => miss.file === trackRel && !miss.destination))
      noteMiss(state, { file: trackRel, reason: "the recovered move left the track card alone; check the task's row and links there by hand" })
  }
  state.rewritten.push(...linkedFiles.rewritten)
  state.not_rewritten_count += linkedFiles.not_rewritten_count
  state.not_rewritten = [...state.not_rewritten, ...linkedFiles.not_rewritten].slice(0, MAX_EXAMPLES)
  return state
}

/** One link report for a retry that also wrote the links an interrupted archive never reached. */
export function mergeLinkStates(recovered, planned) {
  const rewritten = [...new Set([...recovered.rewritten, ...planned.rewritten])]
  // The recovery reads the files before the plan rewrites them, so its misses can be out of date or named again.
  const known = new Set([...rewritten, ...planned.not_rewritten.map(miss => miss.file)])
  const left = recovered.not_rewritten.filter(miss => !known.has(miss.file))
  return {
    rewritten,
    not_rewritten: [...left, ...planned.not_rewritten].slice(0, MAX_EXAMPLES),
    not_rewritten_count: recovered.not_rewritten_count - (recovered.not_rewritten.length - left.length) + planned.not_rewritten_count,
  }
}

/**
 * Lists what moving `srcDir` to `archiveDir` affects, before anything moves: the task's own Markdown files (outbound) and every other
 * Markdown file in the desk that links into the task (inbound). `track.md` is folded into the track update the archive already makes,
 * so the returned `trackPlan` carries its rewritten links into the same commit. When the desk cannot be listed, `plan` is null and the
 * reason is in `state`. Returns `{ plan, state, trackPlan }`. With `relocated` the folder has already moved, by an archive that stopped
 * before it wrote these links, and the track update is left to `planRetryTrackLinks`.
 */
export async function planArchiveLinks({ effectiveRoot, srcDir, archiveDir, track, slug, trackFile, trackPlan, spawnGit, relocated = false }) {
  const state = { rewritten: [], not_rewritten: [], not_rewritten_count: 0 }
  try {
    const sourcePrefix = deskPath(effectiveRoot, srcDir)
    const destinationPrefix = deskPath(effectiveRoot, archiveDir)
    const plan = {
      sourcePrefix, destinationPrefix, state,
      outbound: (await markdownFiles(relocated ? archiveDir : srcDir)).map((file) => posixPath(path.relative(relocated ? archiveDir : srcDir, file))),
      inbound: [],
    }
    const trackRel = `${track}/track.md`
    let trackText = null
    for (const file of await markdownFiles(effectiveRoot)) {
      const rel = deskPath(effectiveRoot, file)
      if (under(rel, relocated ? destinationPrefix : sourcePrefix) || (relocated && rel === trackRel)) continue
      try {
        const buffer = await fs.readFile(file)
        if (!buffer.toString("utf8").includes(slug)) continue
        const text = utf8Text(buffer)
        if (text === null) {
          noteMiss(state, { file: rel, reason: NOT_UTF8 })
          continue
        }
        if (rel === trackRel) {
          trackText = text
          continue
        }
        const linked = rewriteForMove({ text, filePath: rel, sourcePrefix, destinationPrefix })
        if (linked.rewritten === 0 && linked.unresolved.length === 0) continue
        plan.inbound.push({ file, rel, before: buffer, after: linked.text, rewritten: linked.rewritten, unresolved: linked.unresolved })
      } catch (error) {
        noteMiss(state, { file: rel, reason: error.message })
      }
    }
    for (const cited of await planCitationRewrites({ root: effectiveRoot, pairs: [[sourcePrefix, destinationPrefix]] }))
      plan.inbound.push({ ...cited, unresolved: [] })
    const nextTrackPlan = trackText === null ? trackPlan
      : await composeTrackLinks({ plan, trackPlan, trackFile, trackRel, trackText, effectiveRoot, spawnGit })
    return { plan, state, trackPlan: nextTrackPlan }
  } catch (error) {
    /* istanbul ignore next -- see planFailed. */
    return planFailed(state, `${track}/${slug}`, error, trackPlan)
  }
}

// Whether a moved file still holds a link written for the old folder: it leads nowhere from the new one, and somewhere from the old one.
async function linksFromOldFolder({ text, rel, effectiveRoot, sourcePrefix, destinationPrefix }) {
  if (movePathSpans(text, sourcePrefix, destinationPrefix).paths > 0) return true
  const there = target => fs.access(path.join(effectiveRoot, target)).then(() => true, () => false)
  for (const { now, meant } of movedTargets({ text, filePath: rel, sourcePrefix, destinationPrefix }))
    if (!await there(now) && await there(meant)) return true
  return false
}

// Whether all that changed in `file` since its last commit is what the archive writes there. Anything else in it is somebody's own unfinished work.
async function onlyArchived({ file, physicalRoot, effectiveRoot, srcDir, archiveDir, trackFile, status, spawnGit }) {
  const held = git(spawnGit, physicalRoot, ["show", `HEAD:./${file}`])
  const disk = await fs.readFile(path.join(physicalRoot, file), "utf8").catch(() => null)
  // Git can save a file with other line endings than the checkout has.
  const lines = (text) => text.replaceAll("\r\n", "\n").trimEnd()
  if (!held.ok || disk === null) return false
  // In the track card, the archive sets the task's state in the same write.
  const row = file === deskPath(effectiveRoot, trackFile) ? setTaskState(held.stdout, path.basename(srcDir), status) : null
  return lines(archivedText({ text: row ?? held.stdout, rel: file, effectiveRoot, srcDir, archiveDir })) === lines(disk)
}

/** What an archive left undone in the task's links once its move is committed, or where Git can't say, as a link report. Only reads. */
export async function staleArchiveLinks({ effectiveRoot, srcDir, archiveDir, track, slug, trackFile, status, spawnGit }) {
  const { plan, state } = await planArchiveLinks({ effectiveRoot, srcDir, archiveDir, track, slug, trackFile, trackPlan: null, spawnGit, relocated: true })
  /* istanbul ignore next -- see planFailed. */
  if (plan === null) return state
  const moved = []
  for (const name of plan.outbound) {
    const rel = `${plan.destinationPrefix}/${name}`
    // An archive never rewrites a file that isn't UTF-8, so one says nothing about where it stopped.
    const text = await fs.readFile(path.join(archiveDir, name)).then(utf8Text, () => null)
    if (text !== null && await linksFromOldFolder({ text, rel, effectiveRoot, ...plan })) moved.push(rel)
  }
  const stale = new Set(plan.inbound.filter((entry) => entry.rewritten > 0).map((entry) => entry.rel))
  const trackText = await fs.readFile(trackFile, "utf8").catch(() => "")
  if (rewriteForMove({ text: trackText, filePath: `${track}/track.md`, sourcePrefix: plan.sourcePrefix, destinationPrefix: plan.destinationPrefix }).rewritten > 0) stale.add(`${track}/track.md`)
  for (const file of stale) noteMiss(state, { file, reason: "it still links to the task's old folder, because the archive stopped before it updated this file" })
  for (const file of moved) noteMiss(state, { file, reason: "its links are still written for the task's old folder, because the archive stopped before it updated this file" })
  if (!isGitRepository(effectiveRoot, spawnGit)) return state
  const physicalRoot = await fs.realpath(effectiveRoot)
  const { files } = changedLinks({ physicalRoot, head: "HEAD", scope: [], spawnGit }, slug, [])
  for (const file of files) if (!stale.has(file) && !moved.includes(file) && await onlyArchived({ file, physicalRoot, effectiveRoot, srcDir, archiveDir, trackFile, status, spawnGit }))
    noteMiss(state, { file, reason: `it has changes that name ${slug} and aren't committed yet, which the stopped archive may have made. Check them with git diff, then commit them.` })
  return state
}

// A file the stopped archive already updated no longer shows which links it had to leave, so its committed text is asked.
function noteStillUnresolved({ plan, prepared, name, rel }) {
  const text = prepared.committedText(name)
  if (text !== null) noteUnresolved(plan.state, rel, rewriteForMove({ text, filePath: rel, sourcePrefix: plan.sourcePrefix, destinationPrefix: plan.destinationPrefix }).unresolved)
}

/**
 * Applies a plan after the folder has moved: the task's other Markdown files are rewritten in place, and inbound files go through
 * `prepared.relinkInbound`, which also stages them into the archive commit. Never throws.
 */
export async function relinkArchiveLinks({ plan, prepared, archiveDir, noteChange }) {
  const { state, sourcePrefix, destinationPrefix } = plan
  for (const name of plan.outbound) {
    if (name === "task.md") continue
    const file = path.join(archiveDir, name)
    const rel = `${destinationPrefix}/${name}`
    if (prepared.rewrote(name)) {
      noteStillUnresolved({ plan, prepared, name, rel })
      continue
    }
    try {
      const buffer = await fs.readFile(file)
      if (!prepared.holds(name, buffer)) {
        noteMiss(state, { file: rel, reason: "it changed after the archive read it" })
        continue
      }
      const text = utf8Text(buffer)
      if (text === null) {
        noteMiss(state, { file: rel, reason: NOT_UTF8 })
        continue
      }
      const linked = rewriteForMove({ text, filePath: rel, sourcePrefix, destinationPrefix })
      const unsure = prepared.unsure(name)
      if (linked.rewritten > 0 && unsure !== null) {
        noteMiss(state, { file: rel, reason: unsureNote(unsure) })
        continue
      }
      noteUnresolved(state, rel, linked.unresolved)
      if (linked.rewritten === 0) continue
      await prepared.cardWriting(linked.text, name)
      // Recording the text runs Git, which gives another writer time to save.
      if (!prepared.holds(name, await fs.readFile(file))) {
        noteMiss(state, { file: rel, reason: "it changed after the archive read it" })
        continue
      }
      await fs.writeFile(file, linked.text)
      await prepared.cardWritten(linked.text, name)
      state.rewritten.push(rel)
      noteChange(file)
    } catch (error) {
      /* istanbul ignore next -- defensive: a file of the moved folder that cannot be read or written; the report names it and the archive is already moved. */
      noteMiss(state, { file: rel, reason: error.message })
    }
  }
  for (const candidate of plan.inbound) {
    noteUnresolved(state, candidate.rel, candidate.unresolved)
    if (candidate.rewritten === 0 || prepared.leftAlone(candidate.rel)) continue
    let reason = null
    try {
      reason = await prepared.relinkInbound(candidate.file, candidate.before, candidate.after)
    } catch (error) {
      /* istanbul ignore next -- defensive: a Git read that fails after the planned bytes were checked; the file is reported, never guessed at. */
      reason = error.message
    }
    if (reason === null) {
      state.rewritten.push(candidate.rel)
      noteChange(candidate.file)
    } else noteMiss(state, { file: candidate.rel, reason: `its links were not rewritten: ${reason}` })
  }
}

/** The task card's text, `text`, with its own links rewritten for the move. A card that isn't UTF-8 (`readable` false) stays as it is. */
export function relinkedCardText({ plan, text, cardRel, readable, prepared }) {
  if (prepared.rewrote("task.md")) {
    noteStillUnresolved({ plan, prepared, name: "task.md", rel: cardRel })
    return text
  }
  if (!readable) {
    noteMiss(plan.state, { file: cardRel, reason: NOT_UTF8 })
    return text
  }
  const linked = rewriteForMove({ text, filePath: cardRel, sourcePrefix: plan.sourcePrefix, destinationPrefix: plan.destinationPrefix })
  const unsure = prepared.unsure("task.md")
  if (linked.rewritten > 0 && unsure !== null) {
    noteMiss(plan.state, { file: cardRel, reason: unsureNote(unsure) })
    return text
  }
  noteUnresolved(plan.state, cardRel, linked.unresolved)
  if (linked.rewritten === 0) return text
  plan.state.rewritten.push(cardRel)
  return linked.text
}

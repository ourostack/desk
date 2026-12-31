// Plans the Markdown link rewrites a task_archive move needs, before the folder moves, and applies them afterwards. A file that cannot be
// checked or rewritten is reported in the `links` report; it never stops the archive.
import { existsSync, promises as fs } from "node:fs"
import * as path from "node:path"
import { linkSpots, linkTargets, movedLinks, rewriteForMove } from "../util/archive-links.js"
import { git } from "../util/cas-commit.js"
import { isGitRepository } from "../util/git-stage.js"
import { planCitationRewrites, rewriteCitations } from "../util/citations.js"
import { setTaskArchiveLinks } from "./track-row.js"
import { changedNames, readOnlyEnv, readsWorktreeNames } from "../util/read-only-git.js"

const SKIP_DIRS = new Set(["node_modules", ".git", ".state", "_cache", "_worktrees"])
const MAX_EXAMPLES = 5
const MAX_FIELD = 512
const posixPath = (file) => file.split(path.sep).join("/")
const deskPath = (root, file) => posixPath(path.relative(root, file))
const under = (target, prefix) => target === prefix || target.startsWith(`${prefix}/`)
const NOT_UTF8 = "the file is not UTF-8 text, so its links were not checked"
const unsureNote = (why) => `${why}, so Desk can't tell whether its links are already up to date; check them by hand`
const UNREADABLE = "the file couldn't be read, so its links were not checked"
const EITHER = "this link leads to a file from the task's old folder and to another from the new one, so Desk can't tell which it should open; check it by hand"

// A folder inside `dir` that can't be listed goes to `unlisted(folder, error)`, so the files beside it are still found.
async function markdownFiles(dir, unlisted, out = []) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await markdownFiles(file, unlisted, out).catch((error) => unlisted(file, error))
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
    const call = (argv, env = process.env) => spawnGit("git", ["-C", root, ...argv], { windowsHide: true, encoding: "utf8", timeout: 10000, env })
    const answer = readsWorktreeNames(args) ? changedNames(args, call) : call(args)
    return answer.status !== 0 || String(answer.stdout).trim() !== ""
  })
}

function noteMiss(state, entry) {
  state.not_rewritten.push(entry)
}

/**
 * The two texts an archive can have made of the track card `text`: `row` has only the Tasks table's link moved, `full` every link into the task.
 * Each is null when it changes nothing. An archive writes `full`.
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
export function archivedText({ text, rel, effectiveRoot, srcDir, archiveDir }) {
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
  ], { env: readOnlyEnv() })
  return changed.ok ? { files: changed.stdout.split("\0").filter(Boolean) } : { files: [], error: changed.stderr }
}

/**
 * The link report for the files outside the archive, once the interruption has lost the plan that rewrote them. `wrote` names the files Desk recorded writing.
 * `adopt(file, archived)` takes a file that holds exactly what was recorded into the commit (true), leaves any other alone (`{ reason }`), or finds nothing unfinished in it (null).
 * `left` lists every file left alone, so the retry's own link update leaves it alone too.
 */
export async function recoverLinkedFiles(git, { effectiveRoot, srcDir, archiveDir, staged, wrote }, adopt) {
  const left = []
  const state = { rewritten: [], not_rewritten: [], left }
  const slug = path.basename(srcDir)
  const unchecked = error => noteMiss(state, { file: ".", reason: `Asked for the changed files that link to ${slug}, Git answered: ${error}. Run git diff and git diff --cached to check for unfinished link updates.` })
  const changed = changedLinks(git, slug, [deskPath(effectiveRoot, path.join(path.dirname(srcDir), "track.md"))])
  if (changed.error !== undefined) unchecked(changed.error)
  for (const file of new Set([...wrote, ...changed.files])) {
    const adopted = await adopt(file, text => archivedText({ text, rel: file, effectiveRoot, srcDir, archiveDir })).catch((error) => {
      // Only a file that can't be read is left out. Anything else, such as Git failing, stops the retry as before.
      if (!["EACCES", "EPERM"].includes(error.code)) throw error
      return { reason: `its permissions don't let Desk read it (${error.code})` }
    })
    if (adopted === true) state.rewritten.push(file)
    else if (adopted !== null) {
      left.push(file)
      noteMiss(state, { file, reason: `The recovered move left this file alone because ${adopted.reason}. Check its links to ${slug}; git diff and git diff --cached show any changes not yet committed.` })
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
    not_rewritten_count: state.not_rewritten.length,
    not_rewritten: state.not_rewritten.slice(0, MAX_EXAMPLES).map((entry) => example(entry, display)),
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
  const state = { rewritten: [], not_rewritten: [] }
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
  state.not_rewritten.push(...linkedFiles.not_rewritten)
  return state
}

/** One link report for a retry that also wrote the links an interrupted archive never reached. */
export function mergeLinkStates(recovered, planned) {
  const rewritten = [...new Set([...recovered.rewritten, ...planned.rewritten])]
  // The recovery reads the files before the plan rewrites them, so its misses can be out of date or named again. A single link the plan
  // couldn't rewrite says nothing about the rest of its file.
  const known = new Set([...rewritten, ...planned.not_rewritten.filter(miss => !miss.destination).map(miss => miss.file)])
  const left = recovered.not_rewritten.filter(miss => !known.has(miss.file))
  return {
    rewritten,
    not_rewritten: [...left, ...planned.not_rewritten],
  }
}

/** Where the card's file is, from the desk root, when `task.md` in `folder` is a link to a file outside it; that file does not move. Null otherwise. */
async function cardKeptElsewhere(effectiveRoot, folder) {
  const file = await fs.realpath(path.join(folder, "task.md")).catch(() => null)
  if (file === null) return null
  const rel = deskPath(await fs.realpath(effectiveRoot), file)
  return under(rel, deskPath(await fs.realpath(effectiveRoot), await fs.realpath(folder))) ? null : rel
}

/**
 * Lists what moving `srcDir` to `archiveDir` affects, before anything moves: the task's own Markdown files (outbound) and every other
 * Markdown file in the desk that links into the task (inbound). `track.md` is folded into the track update the archive already makes,
 * so the returned `trackPlan` carries its rewritten links into the same commit. When the desk cannot be listed, `plan` is null and the
 * reason is in `state`. Returns `{ plan, state, trackPlan }`. With `relocated` the folder has already moved, by an archive that stopped
 * before it wrote these links, and the track update is left to `planRetryTrackLinks`. A card kept elsewhere is left to `relinkedCardText`, except with
 * `reportOnly`, when nobody rewrites it.
 */
export async function planArchiveLinks({ effectiveRoot, srcDir, archiveDir, track, slug, trackFile, trackPlan, spawnGit, relocated, reportOnly }) {
  const state = { rewritten: [], not_rewritten: [] }
  const missed = (rel, reason) => { if (!state.not_rewritten.some((miss) => miss.file === rel)) noteMiss(state, { file: rel, reason }) }
  const unlisted = (dir, error) => missed(deskPath(effectiveRoot, dir), `this folder couldn't be listed (${error.code}), so the links in it were not checked`)
  try {
    const sourcePrefix = deskPath(effectiveRoot, srcDir)
    const destinationPrefix = deskPath(effectiveRoot, archiveDir)
    const linkedCard = await cardKeptElsewhere(effectiveRoot, relocated ? archiveDir : srcDir)
    const plan = {
      sourcePrefix, destinationPrefix, linkedCard, state,
      outbound: (await markdownFiles(relocated ? archiveDir : srcDir, unlisted)).map((file) => posixPath(path.relative(relocated ? archiveDir : srcDir, file))),
      inbound: [],
    }
    const trackRel = `${track}/track.md`
    let trackText = null
    for (const file of await markdownFiles(effectiveRoot, unlisted)) {
      const rel = deskPath(effectiveRoot, file)
      if (under(rel, relocated ? destinationPrefix : sourcePrefix) || (relocated && rel === trackRel) || (rel === linkedCard && !reportOnly)) continue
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
    for (const cited of await planCitationRewrites({ root: effectiveRoot, pairs: [[sourcePrefix, destinationPrefix]], unread: missed }))
      plan.inbound.push({ ...cited, unresolved: [] })
    const nextTrackPlan = trackText === null ? trackPlan
      : await composeTrackLinks({ plan, trackPlan, trackFile, trackRel, trackText, effectiveRoot, spawnGit })
    return { plan, state, trackPlan: nextTrackPlan }
  } catch (error) {
    /* istanbul ignore next -- see planFailed. */
    return planFailed(state, `${track}/${slug}`, error, trackPlan)
  }
}

const UNCOMMITTED = "the archive updated its links to the task's new folder, but they aren't committed yet; commit this file"
const STILL_OLD = "it still names the task's old folder"
const INNER_OLD = "its links are still written for the task's old folder"
const NEW_OLD_LINK = "it links to the task's old folder"

// Every place a text points, in order: Markdown links and backticked paths, or the paths a JSON record cites.
const spotsOf = (text, rel) => rel.endsWith(".md") ? linkSpots(text)
  : [...text.matchAll(/[A-Za-z0-9_./-]+/gu)].map((match) => ({ target: match[0], start: match.index, end: match.index + match[0].length }))

// The text that ends where a link starts, read backwards, and the text that starts where it ends. Half a character marks the end of the file, because
// a whole text never has one there: two links that both end their file share that too.
const NEARBY = 200
const beforeLink = (text, { start }) => (text.slice(Math.max(0, start - NEARBY), start).split("").reverse().join("") + "\ud800").slice(0, NEARBY)
const afterLink = (text, { end }) => (text.slice(end, end + NEARBY) + "\udc00").slice(0, NEARBY)
function shared(one, other) {
  let n = 0
  while (n < one.length && one[n] === other[n]) n++
  return n
}
/**
 * Says how many characters a text shares with the start of each of `texts`: `fill(text, sums)` adds the counts to `sums`. The texts are sorted once. What a
 * text shares with one further away in that order is the least any two neighbours on the way share, so no pair is compared character by character.
 */
function sharers(texts) {
  const order = texts.map((_, index) => index).sort((one, other) => texts[one] < texts[other] ? -1 : 1)
  const steps = order.map((index, at) => at === 0 ? 0 : shared(texts[order[at - 1]], texts[index]))
  return (text, sums) => {
    let low = 0, high = order.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (texts[order[middle]] < text) low = middle + 1
      else high = middle
    }
    if (low < order.length) for (let at = low, least = shared(text, texts[order[at]]); at < order.length; at++) {
      if (at > low) least = Math.min(least, steps[at])
      sums[order[at]] += least
    }
    if (low > 0) for (let at = low - 1, least = shared(text, texts[order[at]]); at >= 0; at--) {
      if (at < low - 1) least = Math.min(least, steps[at + 1])
      sums[order[at]] += least
    }
  }
}
// The text around a link, `radius` characters each way, and the link itself: the same for two links means nothing near them differs.
const around = (text, { target, start, end }, radius) =>
  JSON.stringify([target, start < radius ? "^" : "", text.slice(Math.max(0, start - radius), start), text.slice(end, end + radius), text.length - end < radius ? "$" : ""])

/**
 * The targets the archive would have moved in `before` that `now` still has where they were. One link's new text can be another's old one, and a later
 * note can name the old folder, so each link is found again by the text around it: as it was, or as `after` has it. The best fit is taken first, and
 * a link in `now` stands for one link of `before`. Links whose surroundings are all the same are paired first: nothing fits those better. The rest are
 * compared with each other, which stays quick up to `COMPARED` pairs. In a file with more, the surroundings are narrowed step by step first.
 */
const COMPARED = 4_000_000
function leftOver({ before, after, now, rel }) {
  const texts = [before, after, now].map((text) => text.replaceAll("\r\n", "\n")), [was, wanted] = texts.slice(0, 2).map((text) => spotsOf(text, rel))
  const places = was.map((place, index) => ({ place, moved: wanted[index] })).filter(({ place, moved }) => moved.target !== place.target)
  // Every word of a JSON record could be a path, so only those that can stand for one of these links are looked at.
  const targets = new Set(places.flatMap(({ place, moved }) => [place.target, moved.target])), is = spotsOf(texts[2], rel).filter((spot) => targets.has(spot.target))
  const taken = new Set(), kept = []
  const pair = (place, spot, old) => {
    taken.add(place).add(spot)
    if (old) kept.push(place.target)
  }
  const free = () => [places.filter(({ place }) => !taken.has(place)), is.filter((spot) => !taken.has(spot))]
  for (const radius of [NEARBY, 50, 10, 0]) {
    const [open, spots] = free()
    if (radius < NEARBY && open.length * spots.length <= COMPARED) break
    const alike = new Map()
    for (const { place, moved } of open) for (const [text, link, old] of [[texts[0], place, true], [texts[1], moved, false]]) {
      const key = around(text, link, radius)
      if (!alike.has(key)) alike.set(key, [])
      alike.get(key).push({ place, old })
    }
    // The last one is taken first, so that nothing is moved up.
    for (const same of alike.values()) same.reverse()
    for (const spot of spots) {
      const same = alike.get(around(texts[2], spot, radius)) ?? []
      while (same.length > 0 && taken.has(same.at(-1).place)) same.pop()
      if (same.length > 0) pair(same.at(-1).place, spot, same.pop().old)
    }
  }
  const [open, spots] = free()
  const leading = sharers(spots.map((spot) => beforeLink(texts[2], spot))), trailing = sharers(spots.map((spot) => afterLink(texts[2], spot)))
  const fits = (text, link) => {
    const sums = new Uint16Array(spots.length)
    leading(beforeLink(text, link), sums)
    trailing(afterLink(text, link), sums)
    return sums
  }
  // Kept by how well they fit, as numbers: an object for each pair would take far longer than comparing them.
  const pairs = Array.from({ length: 2 * NEARBY + 3 }, () => [])
  open.forEach(({ place, moved }, p) => {
    const asBefore = fits(texts[0], place), asAfter = fits(texts[1], moved)
    spots.forEach((spot, s) => {
      if (spot.target === place.target) pairs[asBefore[s]].push(2 * (p * spots.length + s) + 1)
      if (spot.target === moved.target) pairs[asAfter[s]].push(2 * (p * spots.length + s))
    })
  })
  for (const same of pairs.toReversed()) for (const pick of same) {
    const at = pick >> 1, { place } = open[Math.floor(at / spots.length)], spot = spots[at % spots.length]
    if (!taken.has(place) && !taken.has(spot)) pair(place, spot, pick % 2 === 1)
  }
  return kept
}

/**
 * The files whose links are still old once a task's move is committed, as a link report. Changes no desk file. With `finished`, only a move Desk
 * recorded and never finished is asked about, because an ordinary archive has already named what it had to leave. Without Git, a track card that still
 * links to the old folder also tells of one, because an archive writes it last.
 * `archive` is `stoppedArchive`'s answer. A stopped archive never got to say what it had to leave, so that is named too, once: `state.once` says some
 * of the named files are of that kind.
 */
export async function staleArchiveLinks({ effectiveRoot, srcDir, archiveDir, track, slug, trackFile, spawnGit, archive, finished }) {
  const state = { rewritten: [], not_rewritten: [] }
  if (finished && archive.git && !archive.stopped) return state
  const { plan, state: planned } = await planArchiveLinks({ effectiveRoot, srcDir, archiveDir, track, slug, trackFile, trackPlan: null, spawnGit, relocated: true, reportOnly: true })
  // The desk couldn't be listed, so nothing was checked. An ordinary archive has said so itself.
  if (plan === null) return archive.stopped || archive.open ? planned : state
  const { sourcePrefix, destinationPrefix } = plan
  const fileOf = (rel) => path.join(effectiveRoot, rel)
  const rewrite = (text, rel, mentions) => rewriteForMove({ text, filePath: rel, sourcePrefix, destinationPrefix, mentions })
  // No file has a null character in its name, and Git can't be asked for one.
  const exists = (target) => !target.includes("\0") && (existsSync(fileOf(target)) || archive.holds?.(fileOf(target)) === true)
  const led = (text, rel) => movedLinks({ text, filePath: rel, sourcePrefix, destinationPrefix, exists })
  // The text the archive started from. A file of the moved folder was at its old place then.
  const beforeOf = (rel) => archive.before(fileOf(under(rel, destinationPrefix) ? sourcePrefix + rel.slice(destinationPrefix.length) : rel))
  // Whether `now` still has a link of `before` as it was. Once a commit has put them all right, one that looks the same was written since.
  const keepsOld = (rel, before, now) => {
    const after = archivedText({ text: before, rel, effectiveRoot, srcDir, archiveDir })
    const left = (text) => leftOver({ before, after, now: text, rel })
    let kept = left(now)
    if (under(rel, destinationPrefix)) {
      const { old, either } = led(now, rel)
      if (old) return true
      const undecided = new Set(either)
      kept = kept.filter((target) => target.startsWith("`") || undecided.has(target))
    }
    return kept.length > 0 && !archive.versions(fileOf(rel)).some((text) => left(text).length === 0)
  }
  // `old` is named until it is put right, and `once` only until it has been said.
  const old = new Map(), once = [...planned.not_rewritten]
  let trackUnread = null
  const trackRel = `${track}/track.md`, trackText = await fs.readFile(trackFile, "utf8").catch((error) => {
    if (error.code !== "ENOENT") once.push(trackUnread = { file: trackRel, reason: error.message })
    return ""
  }), trackLinks = rewrite(trackText, trackRel)
  if (finished && !archive.git && !archive.open && trackLinks.rewritten === 0) {
    // The card is the only sign of an archive that stopped, so one that can't be read is worth saying.
    if (trackUnread) noteMiss(state, trackUnread)
    return state
  }
  const outside = [...plan.inbound, { rel: trackRel, before: trackText, ...trackLinks }]
  // Said first, so a reason found below replaces it.
  if (archive.stopped) for (const file of archive.waiting) old.set(deskPath(effectiveRoot, file), UNCOMMITTED)
  for (const { rel, before: held, rewritten, unresolved } of outside) {
    const now = held.toString("utf8"), links = !rel.endsWith(".md") || rewrite(now, rel, false).rewritten > 0
    if (!archive.stopped) {
      // Nothing shows whether text in backticks was there before the archive, so a finished one leaves that alone.
      if (rewritten > 0 && (links || !finished)) old.set(rel, STILL_OLD)
      for (const miss of unresolved) once.push({ file: rel, ...miss })
      continue
    }
    const before = rewritten > 0 ? beforeOf(rel) : null
    if (before !== null && keepsOld(rel, before, now)) old.set(rel, STILL_OLD)
    else if (rewritten > 0 && links) once.push({ file: rel, reason: NEW_OLD_LINK })
    for (const miss of unresolved) once.push({ file: rel, ...miss })
  }
  for (const name of plan.outbound) {
    const rel = `${destinationPrefix}/${name}`, file = path.join(archiveDir, name)
    const bytes = await fs.readFile(file).catch(() => null), text = bytes && utf8Text(bytes)
    const unread = { file: rel, reason: bytes === null ? UNREADABLE : NOT_UTF8 }
    if (!archive.stopped) {
      if (text === null) once.push(unread)
      else if (led(text, rel).old) old.set(rel, INNER_OLD)
      // A link that leads somewhere from the new folder, and nowhere else from the old one, has been put right. From the old folder a right link can lead to a
      // folder the desk is in, which is always there and so shows nothing.
      else {
        const here = linkTargets(text, rel), there = linkTargets(text, `${sourcePrefix}/${name}`)
        for (const miss of rewrite(text, rel).unresolved) {
          const [now, then] = [here, there].map((targets) => targets.get(miss.destination))
          if (miss.destination === null || !exists(now)) once.push({ file: rel, ...miss })
          else if (now !== then && !/^(?:\.\.\/)*\.\.$/u.test(then) && exists(then)) once.push({ file: rel, destination: miss.destination, reason: EITHER })
        }
        for (const destination of new Set(led(text, rel).either)) once.push({ file: rel, destination, reason: EITHER })
      }
      continue
    }
    const before = beforeOf(rel)
    // Git had no such file when the archive started. If Git ignores it, it may have moved with the folder; otherwise somebody has written it since.
    if (before === null && !archive.ignored(file)) continue
    if (text === null) once.push(unread)
    else if (before !== null) {
      if (keepsOld(rel, before, text)) old.set(rel, INNER_OLD)
      const held = new Set(linkSpots(text).map((spot) => spot.target))
      for (const miss of rewrite(before, rel).unresolved) if (miss.destination === null || held.has(miss.destination)) once.push({ file: rel, ...miss })
    } else {
      const { old: stranded, either } = led(text, rel)
      if (stranded) old.set(rel, INNER_OLD)
      if (either.length === 0) continue
      const linked = rewrite(text, rel), updated = archive.updated(file, text, linked.text)
      if (updated === linked.text) old.set(rel, INNER_OLD)
      else if (updated === null) once.push({ file: rel, reason: unsureNote("Git ignores this file") })
    }
  }
  // The track card comes last, because putting it right is how a desk without Git tells that an earlier Desk's archive finished.
  for (const [file, reason] of [...old].sort(([one], [other]) => (one === trackRel) - (other === trackRel))) noteMiss(state, { file, reason })
  if (!archive.stopped && !archive.open) return state
  const keyOf = ({ file, destination }) => destination ? `${file}\n${destination}` : file
  const untold = once.filter((miss) => !archive.told.includes(keyOf(miss)))
  for (const miss of untold) noteMiss(state, miss)
  const saying = untold.slice(0, Math.max(0, MAX_EXAMPLES - old.size))
  state.once = saying.length > 0
  // An unsaved draft can hide links that are still old in the last commit. Nobody is asked to commit it, but the archive isn't finished either.
  const hidden = () => archive.stopped && archive.drafts().map((file) => deskPath(effectiveRoot, file)).some((rel) => {
    const before = beforeOf(rel), committed = archive.committed(fileOf(rel))
    return before !== null && committed !== null && keepsOld(rel, before, committed)
  })
  // Nor is it while a file can't be read: its links may still be old.
  const unread = async () => (await Promise.all(once.map(({ file }) => fs.readFile(fileOf(file)).then(() => false, () => true)))).includes(true)
  if (old.size === 0 && saying.length === untold.length && !hidden() && !await unread()) archive.settle()
  else if (saying.length > 0) archive.tell([...archive.told, ...saying.map(keyOf)])
  return state
}

// A file the stopped archive already updated no longer shows which links it had to leave, so its committed text is asked.
function noteStillUnresolved({ plan, prepared, name, rel }) {
  const text = prepared.committedText(name)
  if (text !== null) noteUnresolved(plan.state, rel, rewriteForMove({ text, filePath: rel, sourcePrefix: plan.sourcePrefix, destinationPrefix: plan.destinationPrefix }).unresolved)
}

/**
 * Applies a plan after the folder has moved: the task's Markdown files other than `card`, which holds its card, are rewritten in place, and inbound files go through
 * `prepared.relinkInbound`, which also stages them into the archive commit. Never throws.
 */
export async function relinkArchiveLinks({ plan, prepared, archiveDir, card, noteChange }) {
  const { state, sourcePrefix, destinationPrefix } = plan
  for (const name of plan.outbound) {
    // The card's own text, wherever it is kept, is rewritten once, together with its status.
    if (name === "task.md" || name === card) continue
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
      const takeBack = await prepared.cardWriting(linked.text, name)
      // Recording the text runs Git, which gives another writer time to save.
      if (!prepared.holds(name, await fs.readFile(file))) {
        takeBack?.()
        noteMiss(state, { file: rel, reason: "it changed after the archive read it" })
        continue
      }
      await fs.writeFile(file, linked.text).catch((error) => {
        takeBack?.()
        throw error
      })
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

/**
 * The task card's text, `text`, which the file `card` holds, with its own links rewritten for the move; `cardRel` is where the folder puts it. A card that
 * isn't UTF-8 (`readable` false) stays as it is.
 */
export function relinkedCardText({ plan, text, cardRel, readable, prepared, card }) {
  const file = plan.linkedCard ?? cardRel
  if (prepared.rewrote(card)) {
    noteStillUnresolved({ plan, prepared, name: card, rel: file })
    return text
  }
  if (!readable) {
    noteMiss(plan.state, { file, reason: NOT_UTF8 })
    return text
  }
  const linked = rewriteForMove({ text, filePath: file, sourcePrefix: plan.sourcePrefix, destinationPrefix: plan.destinationPrefix })
  const unsure = prepared.unsure(card)
  if (linked.rewritten > 0 && unsure !== null) {
    noteMiss(plan.state, { file, reason: unsureNote(unsure) })
    return text
  }
  noteUnresolved(plan.state, file, linked.unresolved)
  if (linked.rewritten === 0) return text
  plan.state.rewritten.push(file)
  return linked.text
}

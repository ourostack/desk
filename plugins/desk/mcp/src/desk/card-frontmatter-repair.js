// Safe owner-directed repair for task cards whose frontmatter repeats a key (#2140).
//
// Boot and desk_doctor stay read-only unless the owner explicitly runs
// `desk_doctor` with `{ repair: "repair_card_frontmatter" }`. Even then, only
// cards inside the caller's own `personPrefix` are scanned, and a card is
// written only when every repeated key resolves unambiguously (identical
// values, matching timestamp instants, earliest `created`, or latest `updated`)
// and the full repaired file passes a strict gray-matter read-back check.
// Conflicting repeated keys, non-mapping headers, BOMs and Git merge conflicts
// are left untouched and reported plainly.

import { isUtf8 } from "node:buffer"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { isDeepStrictEqual } from "node:util"

import { folderHandle } from "./handles.js"
import { loadGrayMatter, redactedRelPath } from "./organization.js"
import { writeFileAtomic } from "../util/fm.js"
import { commitPaths, hasUnmergedPath, isGitRepository, stagePaths } from "../util/git-stage.js"
import { personPrefix } from "../util/paths.js"
import { CARD_FRONTMATTER_REPAIR } from "../tool-schemas.js"
import { schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"

export { CARD_FRONTMATTER_REPAIR }

const BOM = "\uFEFF"
const TOP_KEY = /^(?:([A-Za-z_][A-Za-z0-9_-]*)|"([^"\\]+)"|'([^']+)'):(?:\s|$)/u
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/u

function detectEol(rawText) {
  const index = rawText.indexOf("\n")
  return index > 0 && rawText[index - 1] === "\r" ? "\r\n" : "\n"
}

function timestampMs(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === "string" && ISO_TIMESTAMP.test(value.trim())) {
    const parsed = Date.parse(value.trim())
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

function sameValue(left, right) {
  if (isDeepStrictEqual(left, right)) return true
  const leftMs = timestampMs(left)
  const rightMs = timestampMs(right)
  return leftMs !== null && rightMs !== null && leftMs === rightMs
}

function preferEntry(entries) {
  return entries.find((entry) => typeof entry.value === "string") ?? entries[0]
}

function resolveDuplicateGroup(key, group) {
  const first = group[0]
  if (group.every((entry) => sameValue(first.value, entry.value))) {
    return { ok: true, entry: preferEntry(group) }
  }
  if (key === "created" || key === "updated") {
    const stamped = group.map((entry) => ({ entry, ms: timestampMs(entry.value) }))
    if (stamped.every((item) => item.ms !== null)) {
      const targetMs = key === "created"
        ? Math.min(...stamped.map((item) => item.ms))
        : Math.max(...stamped.map((item) => item.ms))
      return { ok: true, entry: preferEntry(stamped.filter((item) => item.ms === targetMs).map((item) => item.entry)) }
    }
  }
  return { ok: false }
}

function parseRepeatedHeaderEntries(headerLines, matter) {
  const preface = []
  const entries = []
  for (const line of headerLines) {
    if (entries.length === 0 && (line.trim() === "" || line.trimStart().startsWith("#"))) {
      preface.push(line)
      continue
    }
    if (line === "" || /^\s/u.test(line) || /^-(?:\s|$)/u.test(line)) {
      if (entries.length === 0) return { ok: false, reason: "frontmatter is not a block mapping" }
      entries.at(-1).rawLines.push(line)
      continue
    }
    const match = TOP_KEY.exec(line)
    if (match === null) return { ok: false, reason: "frontmatter uses unsupported key syntax" }
    entries.push({ key: match[1] ?? match[2] ?? match[3], rawLines: [line] })
  }
  for (const entry of entries) {
    let parsed
    try {
      parsed = matter(`---\n${entry.rawLines.join("\n")}\n---\n`, {}).data
    } catch {
      return { ok: false, reason: `frontmatter entry for "${entry.key}" cannot be parsed standalone` }
    }
    entry.value = parsed[entry.key]
  }
  return { ok: true, preface, entries }
}

/**
 * Inspects one card's raw text for safe deduplication of repeated frontmatter keys.
 * Returns `{ state: "not_repeated" }`, `{ state: "repairable", repairedText, removedDuplicates }`,
 * `{ state: "conflict", conflicts }`, or `{ state: "unrepairable", reason }`. Never writes.
 */
export function inspectCardFrontmatterRepair(rawText, { matter = loadGrayMatter() } = {}) {
  const eol = detectEol(rawText)
  if (rawText.startsWith(BOM)) return { state: "unrepairable", reason: "frontmatter starts with a byte-order mark" }
  const lines = rawText.split(/\r?\n/u)
  if (lines[0] !== "---") return { state: "not_repeated" }
  const end = lines.indexOf("---", 1)
  if (end === -1) return { state: "not_repeated" }
  try {
    matter(rawText, {})
    return { state: "not_repeated" }
  } catch (error) {
    if (error?.reason !== "duplicated mapping key") {
      return { state: "unrepairable", reason: "frontmatter YAML has a syntax error other than repeated keys" }
    }
  }
  const parsed = parseRepeatedHeaderEntries(lines.slice(1, end), matter)
  if (!parsed.ok) return { state: "unrepairable", reason: parsed.reason }
  const groups = new Map()
  for (const entry of parsed.entries) {
    const list = groups.get(entry.key) ?? []
    list.push(entry)
    groups.set(entry.key, list)
  }
  const kept = []
  const conflicts = []
  const removedDuplicates = {}
  for (const [key, group] of groups) {
    if (group.length === 1) {
      kept.push(group[0])
      continue
    }
    const resolved = resolveDuplicateGroup(key, group)
    if (!resolved.ok) {
      conflicts.push({ key, count: group.length })
      continue
    }
    kept.push(resolved.entry)
    removedDuplicates[key] = group.length - 1
  }
  if (conflicts.length > 0) return { state: "conflict", conflicts }
  const repairedText = [lines[0], ...parsed.preface, ...kept.flatMap((entry) => entry.rawLines), ...lines.slice(end)].join(eol)
  const verified = matter(repairedText, {})
  const expected = Object.fromEntries(kept.map((entry) => [entry.key, entry.value]))
  if (!isDeepStrictEqual(verified.data, expected)) {
    return { state: "unrepairable", reason: "repaired frontmatter did not verify cleanly" }
  }
  return { state: "repairable", repairedText, removedDuplicates }
}

function listDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_") && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * Finds live task cards in the caller's own desk subtree whose frontmatter fails YAML parsing
 * specifically because a top-level key is repeated. Read-only.
 */
export function findRepeatedKeyCards(deskRoot, { person = null, matter = loadGrayMatter() } = {}) {
  const scanRoot = path.resolve(personPrefix(deskRoot, person))
  const found = []
  for (const track of listDirs(scanRoot)) {
    if (person === null && track === "desks") continue
    const trackDir = path.join(scanRoot, track)
    for (const slug of listDirs(trackDir)) {
      const file = path.join(trackDir, slug, "task.md")
      let bytes
      try {
        bytes = readFileSync(file)
      } catch {
        continue
      }
      const rawText = bytes.toString("utf8")
      try {
        matter(rawText, {})
      } catch (error) {
        if (error?.reason === "duplicated mapping key") {
          found.push({
            file,
            relPath: path.relative(deskRoot, file).split(path.sep).join("/"),
            displayPath: redactedRelPath(deskRoot, file),
            handle: folderHandle("task", deskRoot, path.dirname(file)),
            rawText: isUtf8(bytes) ? rawText : null,
          })
        }
      }
    }
  }
  return found
}

/**
 * Repairs every live task card in the owner's desk subtree whose repeated frontmatter keys can be
 * deduplicated without ambiguity, leaving conflicting or Git-conflicted cards untouched.
 */
export async function repairRepeatedKeyCards({
  deskRoot,
  person = null,
  env = process.env,
  spawnGit = spawnSync,
  schedulePush = schedulePushDefault,
  search = null,
  matter = loadGrayMatter(),
}) {
  const cards = findRepeatedKeyCards(deskRoot, { person, matter })
  if (cards.length === 0) {
    return {
      status: "ok",
      repair: CARD_FRONTMATTER_REPAIR,
      repaired: [],
      skipped: [],
      summary: "No task cards with repeated frontmatter keys found in your desk.",
    }
  }
  const onGit = isGitRepository(deskRoot, spawnGit)
  const repaired = []
  const skipped = []
  for (const card of cards) {
    if (card.rawText === null) {
      skipped.push({ path: card.displayPath, handle: card.handle, reason: "The card is not valid UTF-8. Open it in its original encoding and save it as UTF-8 before repairing it." })
      continue
    }
    if (onGit && hasUnmergedPath(path.dirname(card.file), [path.basename(card.file)], spawnGit)) {
      skipped.push({ path: card.displayPath, handle: card.handle, reason: "file has an unresolved Git merge conflict" })
      continue
    }
    const inspection = inspectCardFrontmatterRepair(card.rawText, { matter })
    if (inspection.state !== "repairable") {
      skipped.push({
        path: card.displayPath,
        handle: card.handle,
        reason: inspection.state === "conflict"
          ? `conflicting values for repeated key(s): ${inspection.conflicts.map((item) => item.key).join(", ")}`
          : inspection.reason,
        ...(inspection.conflicts ? { conflicts: inspection.conflicts } : {}),
      })
      continue
    }
    await writeFileAtomic(card.file, inspection.repairedText)
    search?.noteChange(card.relPath)
    repaired.push({ path: card.displayPath, relPath: card.relPath, handle: card.handle, removed_duplicates: inspection.removedDuplicates })
  }

  let commit
  if (onGit && repaired.length > 0) {
    const relPaths = repaired.map((item) => item.relPath)
    const staged = stagePaths(deskRoot, relPaths, spawnGit)
    if (!staged.ok) {
      commit = { status: "failed", reason: staged.stderr }
    } else {
      const committed = commitPaths(
        deskRoot,
        relPaths,
        `desk_doctor: repair repeated frontmatter (${relPaths.length} card${relPaths.length === 1 ? "" : "s"})`,
        spawnGit,
        undefined,
        { keepNewer: relPaths },
      )
      if (committed.ok) schedulePush({ root: deskRoot, env })
      else commit = { status: committed.readback === "unknown" ? "unknown" : "failed", reason: committed.stderr }
    }
  }

  const publicRepaired = repaired.map(({ path: displayPath, handle, removed_duplicates }) => ({ path: displayPath, handle, removed_duplicates }))
  if (publicRepaired.length === 0) {
    return {
      status: "refused",
      repair: CARD_FRONTMATTER_REPAIR,
      repaired: [],
      skipped,
      summary: `Left ${skipped.length} task card${skipped.length === 1 ? "" : "s"} unchanged: repeated frontmatter keys hold conflicting values or unsupported YAML (see skipped).`,
      fix: "Resolve the conflicting or unsupported repeated keys in the named card(s) by hand, then run desk_doctor again.",
    }
  }
  const skippedClause = skipped.length === 0 ? "" : ` Left ${skipped.length} card${skipped.length === 1 ? "" : "s"} unchanged (see skipped).`
  return {
    status: "ok",
    repair: CARD_FRONTMATTER_REPAIR,
    repaired: publicRepaired,
    skipped,
    ...(commit ? { commit } : {}),
    summary: `Repaired repeated frontmatter keys in ${publicRepaired.length} task card${publicRepaired.length === 1 ? "" : "s"}.${skippedClause}`,
  }
}

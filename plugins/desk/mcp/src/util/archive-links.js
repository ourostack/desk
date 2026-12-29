// Rewrites the relative Markdown links in one file for a folder move, touching only the destination spans.
// Paths are desk-relative and posix. Pure: text in, text out.
import { extractMarkdownLinks } from "./markdown-links.cjs"

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/u
const PERCENT_ESCAPE = /%[0-9A-Fa-f]{2}/u
const BACKTICKED = /(?<!`)`([^`\s]+)`(?!`)/gu
const UNWRITABLE_RAW = /[\u0000-\u001f\u007f<>\\#?]/u

const segments = (dir) => (dir === "." ? [] : dir.split("/"))
const dirOf = (file) => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".")
const under = (target, prefix) => target === prefix || target.startsWith(`${prefix}/`)
const moved = (target, sourcePrefix, destinationPrefix) =>
  under(target, sourcePrefix) ? destinationPrefix + target.slice(sourcePrefix.length) : target

function normalize(dir, rel) {
  const out = []
  for (const part of [...segments(dir), ...rel.split("/")]) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop()
      else out.push("..")
    } else out.push(part)
  }
  return out.join("/") || "."
}

function relativeFrom(fromDir, to) {
  const from = segments(fromDir), target = segments(to)
  let common = 0
  while (common < from.length && common < target.length && from[common] === target[common]) common++
  return [...from.slice(common).map(() => ".."), ...target.slice(common)].join("/") || "."
}

function decodeSegment(segment) {
  try { return decodeURIComponent(segment) } catch { return segment }
}

function encodeSegment(segment, percentForm) {
  if (!percentForm) return segment
  return encodeURIComponent(segment).replace(/[!'()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

function writableRaw(segment, angle) {
  if (UNWRITABLE_RAW.test(segment) || PERCENT_ESCAPE.test(segment)) return false
  return angle || !/[\s()]/u.test(segment)
}

// Returns the new destination text, `null` when the link needs no change, or `{ reason }` when it cannot be written.
function relinkDestination(link, { filePath, oldPath, sourcePrefix, destinationPrefix }) {
  const destination = link.destination
  if (destination === "" || SCHEME.test(destination) || destination.startsWith("#") ||
      destination.startsWith("?") || destination.startsWith("/")) return null
  const cut = destination.search(/[?#]/u)
  const pathPart = cut === -1 ? destination : destination.slice(0, cut)
  const suffix = cut === -1 ? "" : destination.slice(cut)
  const rawParts = pathPart.split("/")
  const decodedParts = rawParts.map(decodeSegment)
  const target = normalize(dirOf(oldPath), decodedParts.join("/"))
  const relocated = moved(target, sourcePrefix, destinationPrefix)
  if (relocated === target && filePath === oldPath) return null
  if (relocated === ".." || relocated.startsWith("../")) return { reason: "the target is outside the desk after the move" }
  if (link.destination !== link.raw) return { reason: "the destination uses backslash or entity escapes, so it was not rewritten" }

  let rel = relativeFrom(dirOf(filePath), relocated)
  if (pathPart.endsWith("/") && !rel.endsWith("/")) rel += "/"
  const percentForm = PERCENT_ESCAPE.test(pathPart)
  const rawByDecoded = new Map(decodedParts.map((decoded, index) => [decoded, rawParts[index]]))
  const out = []
  for (const part of rel.split("/")) {
    if (part === "" || part === "." || part === "..") { out.push(part); continue }
    if (rawByDecoded.has(part)) { out.push(rawByDecoded.get(part)); continue }
    if (!percentForm && !writableRaw(part, link.angle)) {
      return { reason: `the new path needs a character the original form cannot hold (${JSON.stringify(part)})` }
    }
    out.push(encodeSegment(part, percentForm))
  }
  const next = out.join("/") + suffix
  return next === link.raw ? null : next
}

/**
 * Rewrites every relative link and backticked desk path in `text` for a move of `sourcePrefix` to `destinationPrefix`. `filePath` is the file's
 * desk-relative path after the move. Returns `{ text, rewritten, unresolved }`; `text` is the input string when nothing changed.
 * `mentions: false` leaves the backticked paths out.
 */
export function rewriteForMove({ text, filePath, sourcePrefix, destinationPrefix, mentions = true }) {
  if (typeof text !== "string") throw Object.assign(new TypeError("Pass the file's text to rewriteForMove: rewriteForMove requires the file's text"), { code: "archive_links_pass_the_file_s_text" })
  const oldPath = under(filePath, destinationPrefix)
    ? sourcePrefix + filePath.slice(destinationPrefix.length) : filePath
  const parsed = extractMarkdownLinks(text)
  if (parsed.diagnostics.some((diagnostic) => diagnostic.code === "parse_budget_exceeded")) {
    return { text, rewritten: 0, unresolved: [{ destination: null, reason: "the link parser ran out of work budget, so this file's links were not checked" }] }
  }
  const edits = [], unresolved = []
  for (const link of parsed.links) {
    const result = relinkDestination(link, { filePath, oldPath, sourcePrefix, destinationPrefix })
    if (result === null) continue
    if (typeof result === "string") edits.push({ start: link.start, end: link.end, text: result })
    else unresolved.push({ destination: link.raw, reason: result.reason })
  }
  let next = text
  for (const edit of edits.sort((left, right) => right.start - left.start)) {
    next = next.slice(0, edit.start) + edit.text + next.slice(edit.end)
  }
  // A desk path in backticks (`track/slug/notes.md`) is a pointer too, though Markdown doesn't link it.
  let paths = 0
  if (mentions) next = next.replace(BACKTICKED, (span, target) => {
    if (!under(target, sourcePrefix)) return span
    paths += 1
    return `\`${moved(target, sourcePrefix, destinationPrefix)}\``
  })
  return { text: next, rewritten: edits.length + paths, unresolved }
}

/** Every link destination and backticked path in `text`, as written, with where it starts and ends, in order. */
export function linkSpots(text) {
  return [...extractMarkdownLinks(text).links.map(({ raw, start, end }) => ({ target: raw, start, end })),
    ...[...text.matchAll(BACKTICKED)].map((match) => ({ target: match[0], start: match.index, end: match.index + match[0].length }))]
    .sort((left, right) => left.start - right.start)
}

/** `text` with the path taken out of every link and backticked path that `rewriteForMove` could change, so a move that changes only those leaves it reading the same. An entry read alone can differ from the same entry read in its whole log: one that closes an earlier entry's code block, or defines a link only another entry uses. */
export function withoutLinkPaths(text) {
  let plain = text
  for (const { target, start, end } of linkSpots(text).reverse()) {
    if (target.startsWith("`") ? target.includes("/") : !SCHEME.test(target) && !/^[#?/]/u.test(target)) plain = plain.slice(0, start) + plain.slice(end)
  }
  return plain
}

// Where a link leads from the folder `dir`, as a desk-relative path.
const targetFrom = (dir, link) => normalize(dir, link.destination.split(/[?#]/u)[0].split("/").map(decodeSegment).join("/"))

/** Where each relative link of the file `filePath` leads, by the link as written. */
export function linkTargets(text, filePath) {
  return new Map(extractMarkdownLinks(text).links.map((link) => [link.raw, targetFrom(dirOf(filePath), link)]))
}

/**
 * Where the links Desk could update in a file of the moved folder lead now. `old` says one leads nowhere from the new folder and somewhere from the
 * old one, so the move left it behind. `either` lists the ones, as written, that lead somewhere from both, which alone says nothing.
 * `exists(path)` answers for a desk-relative path.
 */
export function movedLinks({ text, filePath, sourcePrefix, destinationPrefix, exists }) {
  const oldPath = sourcePrefix + filePath.slice(destinationPrefix.length), either = []
  let old = false
  for (const link of extractMarkdownLinks(text).links) {
    if (typeof relinkDestination(link, { filePath, oldPath, sourcePrefix, destinationPrefix }) !== "string") continue
    const here = targetFrom(dirOf(filePath), link), there = moved(targetFrom(dirOf(oldPath), link), sourcePrefix, destinationPrefix)
    if (here === there || !exists(there)) continue
    if (exists(here)) either.push(link.raw)
    else old = true
  }
  return { old, either }
}

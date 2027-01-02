// The crew roster: the `_meta/desks.md` table that binds each person's
// identity to their own desk, as `desk:session-start` Step 2.6 documents it:
//
//   | alias | identity | path | repo | worker_variant | write_subtree |
//
// Only this table binds people to their desks. The same file name also
// holds other registries: a single-owner hub keeps a cross-desk routing
// registry there (its own "Solo desks" and "Crew desks" tables), and a spoke
// desk keeps a pointer to its hub. Neither has a crew roster, so both are
// single-owner desks, tidied and checked at their own root.
//
// A table is the roster when its header names both `alias` and `identity`.
// Those two columns are the identity-to-desk binding the roster exists for,
// and no other registry uses them. The other four columns describe each desk;
// requiring them too would turn a real crew roster that leaves one out into a
// single-owner desk, and a tidy would then write at the crew root, outside the
// person's own desk. A missing roster must never fail open that way.
//
// Dependency-free: `scripts/tidy-status.js` runs this straight from the
// installed plugin, and hooks may run it on an old Node. `src/factory/derive-run.js`
// also imports it (the one crew rule), and the factory depends on this file
// importing only `node:` modules: keep it that way.

import { lstatSync, readFileSync, statSync } from "node:fs"
import * as path from "node:path"

export const CREW_ROSTER_FILE = path.join("_meta", "desks.md")
export const CREW_ROSTER_KEY_COLUMNS = Object.freeze(["alias", "identity"])

function tableCells(trimmed) {
  return trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim())
}

/**
 * Every Markdown table in `raw`, in order: `[{ header, rows }]`. The header
 * is lowercased; separator rows (`|---|:--:|`) are left out. A table is a run
 * of consecutive lines that start with `|`; any other line ends it.
 */
export function markdownTables(raw) {
  const tables = []
  let current = null
  for (const line of String(raw).split("\n")) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("|")) {
      current = null
      continue
    }
    const cells = tableCells(trimmed)
    if (current === null) {
      current = { header: cells.map((cell) => cell.toLowerCase()), rows: [] }
      tables.push(current)
      continue
    }
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue
    current.rows.push(cells)
  }
  return tables
}

/**
 * The crew roster in `raw` as `[{ alias, identity }]`, one entry per row
 * (either cell may be empty), or null when `raw` has no crew roster table.
 * The first table whose header names every key column is the roster.
 */
export function parseCrewRoster(raw) {
  const roster = markdownTables(raw).find((table) => CREW_ROSTER_KEY_COLUMNS.every((column) => table.header.includes(column)))
  if (roster === undefined) return null
  const aliasAt = roster.header.indexOf("alias")
  const identityAt = roster.header.indexOf("identity")
  return roster.rows.map((cells) => ({ alias: cells[aliasAt] ?? "", identity: cells[identityAt] ?? "" }))
}

/**
 * The crew roster of the desk at `deskRoot`, or null when the desk is not a
 * crew workspace: no `_meta/desks.md`, an unreadable one, or one without the
 * roster table (a hub's routing registry, a spoke's pointer).
 */
export function readCrewRoster(deskRoot) {
  if (typeof deskRoot !== "string" || deskRoot === "") return null
  let raw
  try {
    raw = readFileSync(path.join(deskRoot, CREW_ROSTER_FILE), "utf8")
  } catch {
    return null
  }
  return parseCrewRoster(raw)
}

function isDirectory(file) {
  try {
    return statSync(file).isDirectory()
  } catch {
    return false
  }
}

/**
 * crewWorkspace(deskRoot) -> { crew, roster }
 *
 * Whether the desk is a crew workspace, and its roster rows. It fails closed:
 * a `_meta/desks.md` that cannot be checked or read (a dangling symlink, an
 * unsearchable `_meta/`), a `desks/` folder with no roster file, or a file
 * without a roster next to a `desks/` folder (an older alias-only roster, say)
 * makes a crew workspace with no rows, so no person resolves and nothing is
 * tidied at the crew root. Only a desk with no `desks/` folder and either no
 * file or a file without a roster row that names an alias (a hub's registry, a
 * spoke's pointer, an empty file or an empty roster table) is single-owner.
 */
export function crewWorkspace(deskRoot) {
  if (typeof deskRoot !== "string" || deskRoot === "") return { crew: false, roster: null }
  const file = path.join(deskRoot, CREW_ROSTER_FILE)
  const desks = isDirectory(path.join(deskRoot, "desks"))
  try {
    lstatSync(file)
  } catch (error) {
    // Missing: single-owner unless a `desks/` folder says otherwise. A path
    // that cannot be checked at all (an unsearchable `_meta/`) is crew.
    if (error.code === "ENOENT" && !desks) return { crew: false, roster: null }
    return { crew: true, roster: [] }
  }
  let raw
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return { crew: true, roster: [] }
  }
  // Only a roster with at least one named row makes a crew; an empty table is
  // a template, like a heading-only file or a pointer.
  const roster = parseCrewRoster(raw)
  if (roster !== null && roster.some((row) => row.alias !== "")) return { crew: true, roster }
  return desks ? { crew: true, roster: [] } : { crew: false, roster: null }
}

// Unlike crewWorkspace's precaution against writing at a possible crew root,
// Crew commands need positive evidence. A link isn't evidence about this repo.
function plainText(file) {
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null
  return readFileSync(file, "utf8")
}

function declaration(text) {
  if (text === null) return false
  let config
  try {
    config = JSON.parse(text)
  } catch {
    return false
  }
  return config !== null && typeof config === "object" && !Array.isArray(config) &&
    (Object.keys(config).length === 0 || (Number.isInteger(config.schema_version) && config.schema_version >= 1) ||
      (config.tooling !== null && typeof config.tooling === "object" && !Array.isArray(config.tooling)))
}

export function crewEvidence(root, read = plainText) {
  const absent = { crew: false, roster: null }
  const meta = path.join(root, "_meta")
  const desks = path.join(root, "desks")
  const template = path.join(desks, "_template")
  try {
    const metadata = lstatSync(meta, { throwIfNoEntry: false })
    if (metadata && !metadata.isDirectory()) return { ...absent, obstacle: "_meta" }
    const folder = lstatSync(desks, { throwIfNoEntry: false })
    if (folder && !folder.isDirectory()) return absent
    const registry = path.join(root, CREW_ROSTER_FILE)
    const config = path.join(meta, "crew.json")
    for (const file of [registry, config]) {
      const entry = lstatSync(file, { throwIfNoEntry: false })
      if (entry && !entry.isFile()) return { ...absent, obstacle: path.relative(root, file) }
    }
    const roster = parseCrewRoster(read(registry))
    if (declaration(read(config)) || roster?.some((row) => row.alias !== "")) {
      return { crew: true, roster: roster ?? [] }
    }
    // Before declarations, a crew could be waiting for its first member and
    // first roster row. Don't mistake an arbitrary template for that desk.
    if (lstatSync(template, { throwIfNoEntry: false })?.isDirectory() &&
        read(path.join(template, "AGENTS.md"))?.includes("{{alias}}")) return { crew: true, roster: [] }
    return absent
  } catch (error) {
    return { ...absent, obstacle: path.relative(root, error.path) }
  }
}

function isFile(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/**
 * Whether the desk at `deskRoot` is a real Crew workspace: it holds `_meta/crew.json` (every workspace `crew:start-crew`
 * makes), or a roster with a named row (workspaces made before `crew.json` existed). Only these get member scoping and
 * outrank a saved binding as a start folder. A personal desk with a track folder named `desks` is neither.
 */
export function isCrewWorkspace(deskRoot) {
  if (typeof deskRoot !== "string" || deskRoot === "") return false
  if (isFile(path.join(deskRoot, "_meta", "crew.json"))) return true
  return readCrewRoster(deskRoot)?.some((row) => row.alias !== "") === true
}

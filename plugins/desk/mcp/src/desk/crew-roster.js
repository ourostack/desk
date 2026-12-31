// The crew roster: the `_meta/desks.md` table that binds each person's
// identity to their own desk, as `desk:session-start` Step 2.6 documents it:
//
//   | alias | identity | path | repo | worker_variant | write_subtree |
//
// Only this table makes a workspace a crew workspace. The same file name also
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

// Actions require a declaration or a roster, while ambiguous metadata still
// fails closed rather than inviting a start over a damaged workspace.
export function crewWorkspaceForActions(deskRoot) {
  const workspace = crewWorkspace(deskRoot)
  if (typeof deskRoot !== "string" || deskRoot === "") return workspace
  const meta = path.join(deskRoot, "_meta")
  const roster = readCrewRoster(deskRoot)
  let declared = false
  try {
    const config = JSON.parse(readFileSync(path.join(meta, "crew.json"), "utf8"))
    declared = config !== null && typeof config === "object" && !Array.isArray(config) &&
      ((Number.isInteger(config.schema_version) && config.schema_version >= 1) ||
       (config.tooling !== null && typeof config.tooling === "object" && !Array.isArray(config.tooling)))
  } catch {
    // Missing or unreadable declarations are handled below.
  }
  if (declared || (roster !== null && (workspace.crew || roster.some((row) => row.alias !== "")))) {
    return { crew: true, roster: roster ?? [] }
  }
  if (!workspace.crew) return workspace
  try {
    lstatSync(meta)
    if (!isDirectory(meta)) return { crew: false, roster: null, uncertain: true }
  } catch (error) {
    if (error.code !== "ENOENT") return { crew: false, roster: null, uncertain: true }
  }
  for (const name of ["desks.md", "crew.json"]) {
    try {
      lstatSync(path.join(meta, name))
      return { crew: false, roster: null, uncertain: true }
    } catch (error) {
      if (error.code !== "ENOENT") return { crew: false, roster: null, uncertain: true }
    }
  }
  return { crew: false, roster: null }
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

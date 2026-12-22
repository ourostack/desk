// SQLite index init.
//
// Opens (or creates) the search index, applies schema.sql idempotently and
// returns a SQLite Database handle.

import { createHash } from "node:crypto"
import { readFileSync, mkdirSync, existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import * as path from "node:path"
import Database from "./sqlite.js"
import { ensureDeskIgnores } from "../util/desk-ignores.js"
import { ensureCardGuard } from "../desk/card-commit-guard.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const readSource = (rel) => readFileSync(path.join(__dirname, rel), "utf-8")

// What decides the index's contents. Its hash names the file, so Desk versions that index differently, running side by side, never share one.
const SOURCES = ["schema.sql", "../indexer/index.js", "../indexer/discover.js", "../indexer/exclusions.js", "../indexer/chunk.js", "../indexer/text-hash.js", "../desk/freshness.js"]
let version = null

/** The index file in a desk's state folder. */
export function indexDbPath(stateDir) {
  version ??= SOURCES.reduce((hash, rel) => hash.update(readSource(rel)), createHash("sha256")).digest("hex").slice(0, 12)
  return path.join(stateDir, `desk-index-${version}.sqlite`)
}

/**
 * Open (or create) the desk index DB. Applies the schema and returns a
 * ready-to-use SQLite Database handle.
 *
 * @param {string} deskRoot — absolute path to the desk workspace.
 * @param {object} [opts]
 * @param {string} [opts.dbPath] — override the resolved DB path (used by tests).
 * @returns {import("./sqlite.js").Database}
 */
export function openDb(deskRoot, opts = {}) {
  const dbPath = opts.dbPath ?? indexDbPath(path.join(deskRoot, ".state"))
  const dbDir = path.dirname(dbPath)
  if (!existsSync(dbDir)) {
    mkdirSync(dbDir, { recursive: true })
  }
  // Only the index in its own place: a test's `dbPath` override says nothing about the desk.
  if (opts.dbPath === undefined) {
    ensureDeskIgnores(deskRoot)
    ensureCardGuard(deskRoot)
  }
  const db = new Database(dbPath)
  try {
    // Sessions share the file: WAL lets them read while one writes, and a writer waits for another's short transaction.
    db.pragma("busy_timeout = 5000")
    db.pragma("journal_mode = WAL")
    db.pragma("synchronous = NORMAL")
    // foreign_keys lets ON DELETE CASCADE actually cascade.
    db.pragma("foreign_keys = ON")
    db.exec(readSource("schema.sql"))
  } catch (error) {
    // An unreadable database fails on the first pragma, after the handle is open. Windows will not rename or delete a file that is still open, so the quarantine that moves a corrupt index aside would fail while the handle waits for garbage collection.
    try { db.close() } catch { /* the original error is the one to report */ }
    throw error
  }
  return db
}

/** Clean shutdown — close DB handle. Safe to call multiple times. */
export function closeDb(db) {
  if (db && db.open) {
    db.close()
  }
}

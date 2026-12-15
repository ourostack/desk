// SQLite index init.
//
// Opens (or creates) the search index, applies schema.sql idempotently and
// returns a SQLite Database handle. The search engine opens it in
// memory (`dbPath: ":memory:"`); without `dbPath` it is
// `<deskRoot>/.state/desk-index.sqlite`.

import { readFileSync, mkdirSync, existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import * as path from "node:path"
import Database from "./sqlite.js"
import { ensureStateIgnored } from "../util/state-ignore.js"
import { ensureCardGuard } from "../desk/card-commit-guard.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** Read the schema.sql file as a string. Exposed for tests + diagnostics. */
function readSchemaSql() {
  return readFileSync(path.join(__dirname, "schema.sql"), "utf-8")
}

/**
 * Resolve the on-disk path where the index DB lives for a given desk root.
 * Lives under `<root>/.state/` per desk-search-design §3.
 */
export function indexDbPath(deskRoot) {
  return path.join(deskRoot, ".state", "desk-index.sqlite")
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
  const dbPath = opts.dbPath ?? indexDbPath(deskRoot)
  const dbDir = path.dirname(dbPath)
  if (!existsSync(dbDir)) {
    mkdirSync(dbDir, { recursive: true })
  }
  // Only the index in its own place: a test's `dbPath` override says nothing about the desk.
  if (opts.dbPath === undefined) {
    ensureStateIgnored(deskRoot)
    ensureCardGuard(deskRoot)
  }
  const db = new Database(dbPath)
  try {
    // foreign_keys lets ON DELETE CASCADE actually cascade. WAL and FULL matter only for an index on disk.
    db.pragma("journal_mode = WAL")
    db.pragma("synchronous = FULL")
    db.pragma("foreign_keys = ON")
    runMigrations(db)
  } catch (error) {
    // An unreadable database fails on the first pragma, after the handle is open. Windows will not rename or delete a file that is still open, so the quarantine that moves a corrupt index aside would fail while the handle waits for garbage collection.
    try { db.close() } catch { /* the original error is the one to report */ }
    throw error
  }
  return db
}

/** Apply schema.sql; every statement is idempotent (IF NOT EXISTS). */
export function runMigrations(db) {
  db.exec(readSchemaSql())
  const cols = new Set(db.prepare("PRAGMA table_info(docs)").all().map((col) => col.name))
  for (const col of ["snapshot_date", "log_entries"]) {
    if (!cols.has(col)) db.exec(`ALTER TABLE docs ADD COLUMN ${col} TEXT`)
  }
}

/** Clean shutdown — close DB handle. Safe to call multiple times. */
export function closeDb(db) {
  if (db && db.open) {
    db.close()
  }
}

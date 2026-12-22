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
import { TOMBSTONE_LEDGER_PATH } from "../artifacts/tombstones.js"
import { deskPluginRoot } from "../package-metadata.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const readSource = (rel) => readFileSync(path.join(__dirname, rel), "utf-8")

// What decides the index's contents, with the redaction ledger. Its hash names the file, so Desk versions that index differently, running side by side, never share one.
const SOURCES = ["schema.sql", "../indexer/index.js", "../indexer/discover.js", "../indexer/exclusions.js", "../indexer/chunk.js", "../indexer/text-hash.js", "../desk/freshness.js", "../artifacts/tombstones.js"]
let version = null

/** The index file in a desk's state folder. */
export function indexDbPath(stateDir) {
  if (version === null) {
    const ledger = path.join(deskPluginRoot(), TOMBSTONE_LEDGER_PATH)
    const hash = SOURCES.reduce((sum, rel) => sum.update(readSource(rel)), createHash("sha256"))
    version = hash.update(existsSync(ledger) ? readFileSync(ledger) : "").digest("hex").slice(0, 12)
  }
  return path.join(stateDir, `desk-index-${version}.sqlite`)
}

/**
 * Open (or create) the desk index DB. Applies the schema and returns a
 * ready-to-use SQLite Database handle.
 *
 * @param {string} deskRoot — absolute path to the desk workspace.
 * @param {object} [opts]
 * @param {string} [opts.dbPath] — override the resolved DB path (used by tests).
 * @param {boolean} [opts.failFast] — use the short write timeout during setup too, for callers that can recover from a busy index.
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
    // SQLite's busy wait blocks the answering thread, even if it is only warming the index in the background.
    db.pragma(opts.failFast ? "busy_timeout = 20" : "busy_timeout = 5000")
    db.pragma("journal_mode = WAL")
    db.pragma("synchronous = NORMAL")
    // foreign_keys lets ON DELETE CASCADE actually cascade.
    db.pragma("foreign_keys = ON")
    db.exec(readSource("schema.sql"))
    if (!opts.failFast) db.pragma("busy_timeout = 20")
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

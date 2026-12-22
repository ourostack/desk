// Section vectors, kept in `.state/desk-vectors.sqlite` by section text hash and model, so a text is embedded once and
// unchanged text is never embedded again. Several sessions on one desk may write it at once; a vector for a text is the
// same whoever writes it, so the first write wins.
import Database from "../db/sqlite.js"
import { existsSync, mkdirSync, renameSync } from "node:fs"
import * as path from "node:path"

export function vectorsDbPath(stateDir) {
  return path.join(stateDir, "desk-vectors.sqlite")
}

function openDatabase(file) {
  const db = new Database(file)
  try {
    db.pragma("journal_mode = WAL")
    db.pragma("busy_timeout = 5000")
    db.exec(`CREATE TABLE IF NOT EXISTS vectors (
      model TEXT NOT NULL, text_hash TEXT NOT NULL, embedding BLOB NOT NULL,
      UNIQUE (model, text_hash)
    )`)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function toFloat32(bytes) {
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
}

/** Opens the SQLite-backed store for `model` without eagerly loading all vectors into RAM. A damaged file is moved aside and a fresh store is started. */
export function openVectorStore(stateDir, model, { now = Date.now } = {}) {
  mkdirSync(stateDir, { recursive: true })
  const file = vectorsDbPath(stateDir)
  let db
  try {
    db = openDatabase(file)
  } catch (error) {
    if (error.code !== "SQLITE_NOTADB" && error.code !== "SQLITE_CORRUPT") throw error
    const aside = `${file}.corrupt-${now()}`
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(file + suffix)) renameSync(file + suffix, aside + suffix)
    db = openDatabase(file)
  }
  const hasStmt = db.prepare("SELECT 1 FROM vectors WHERE model = ? AND text_hash = ?")
  const getStmt = db.prepare("SELECT embedding FROM vectors WHERE model = ? AND text_hash = ?")
  const keysStmt = db.prepare("SELECT text_hash FROM vectors WHERE model = ?").pluck()
  const countStmt = db.prepare("SELECT COUNT(*) FROM vectors WHERE model = ?").pluck()
  const insert = db.prepare("INSERT OR IGNORE INTO vectors (model, text_hash, embedding) VALUES (?, ?, ?)")
  const save = db.transaction((entries) => {
    for (const [hash, vector] of entries) insert.run(model, hash, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength))
  })
  // A vector that cannot be read is one Desk does not have: exact words cover its section.
  const read = (statement, hash) => {
    try {
      return statement.get(model, hash)
    } catch {
      return undefined
    }
  }
  const vectors = {
    has(hash) {
      return read(hasStmt, hash) !== undefined
    },
    get(hash) {
      const row = read(getStmt, hash)
      return row === undefined ? undefined : toFloat32(row.embedding)
    },
    keys() {
      return keysStmt.iterate(model)
    },
    get size() {
      return countStmt.get(model)
    },
  }
  return {
    vectors,
    /** Saves `[textHash, Float32Array]` pairs directly to SQLite. */
    save(entries) {
      save(entries)
    },
    close() {
      db.close()
    },
  }
}

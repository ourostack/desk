// Section vectors, kept in `.state/desk-vectors.sqlite` by section text hash and model, so a text is embedded once and
// unchanged text is never embedded again. Several sessions on one desk may write it at once; a vector for a text is the
// same whoever writes it, so the first write wins.
import Database from "../db/sqlite.js"
import { existsSync, mkdirSync, renameSync, statSync } from "node:fs"
import * as path from "node:path"

export function vectorsDbPath(stateDir) {
  return path.join(stateDir, "desk-vectors.sqlite")
}

function openDatabase(file) {
  const db = new Database(file)
  try {
    db.pragma("busy_timeout = 5000")
    db.pragma("journal_mode = WAL")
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

const damaged = (error) => /^SQLITE_(?:NOTADB|CORRUPT)/u.test(error.code)

/** Opens the SQLite-backed store for `model` without eagerly loading all vectors into RAM. A damaged file, found now or by a later read or save, is moved aside and a fresh store is started. */
export function openVectorStore(stateDir, model, { now = Date.now } = {}) {
  mkdirSync(stateDir, { recursive: true })
  const file = vectorsDbPath(stateDir)
  const fileId = () => statSync(file, { bigint: true, throwIfNoEntry: false })?.ino
  let db, openedFile, statements
  let replacements = 0
  let immovable = false
  let reopen = false

  function open() {
    db = openDatabase(file)
    reopen = false
    openedFile = fileId()
    statements = {
      has: db.prepare("SELECT 1 FROM vectors WHERE model = ? AND text_hash = ?"),
      get: db.prepare("SELECT embedding FROM vectors WHERE model = ? AND text_hash = ?"),
      hashes: db.prepare("SELECT text_hash FROM vectors WHERE model = ? ORDER BY text_hash").pluck(),
      // The unary plus keeps SQLite off the hash index: in the file's own order the rows are read once, one after another, and not at 100,000 places.
      all: db.prepare("SELECT text_hash, embedding FROM vectors WHERE +model = ?"),
      insert: db.prepare("INSERT OR IGNORE INTO vectors (model, text_hash, embedding) VALUES (?, ?, ?)"),
    }
  }

  function moveAside() {
    const aside = `${file}.corrupt-${now()}`
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(file + suffix)) renameSync(file + suffix, aside + suffix)
  }

  function repairing(work) {
    try {
      // A repair that could not open the new file, busy in another session, left this one without any.
      if (reopen) open()
      return work()
    } catch (error) {
      if (!damaged(error) || immovable) throw error
      db.close()
      reopen = true
      // Unless another session has started a fresh file already.
      if (openedFile === fileId()) {
        try {
          moveAside()
        } catch {
          // Windows refuses while another session has the file open: this one goes on with the vectors it can still read, and tries again at its next save.
          immovable = true
        }
      }
      open()
      replacements += 1
      return work()
    }
  }

  // A vector that cannot be read is one Desk does not have: exact words cover its section.
  function read(name, hash) {
    try {
      return repairing(() => statements[name].get(model, hash))
    } catch {
      return undefined
    }
  }

  function vectorOf(hash) {
    const row = read("get", hash)
    return row === undefined ? undefined : toFloat32(row.embedding)
  }

  try {
    open()
  } catch (error) {
    if (!damaged(error)) throw error
    moveAside()
    open()
  }
  return {
    vectors: {
      has: (hash) => read("has", hash) !== undefined,
      get: vectorOf,
    },
    /** Those of `hashes`, in ascending order, with no vector. Both lists are read side by side: looking each one up took seconds on a large desk, with the server answering nothing else. */
    missing(hashes) {
      try {
        return repairing(() => {
          const absent = []
          const stored = statements.hashes.iterate(model)
          let next = stored.next()
          for (const hash of hashes) {
            while (!next.done && next.value < hash) next = stored.next()
            if (next.done || next.value !== hash) absent.push(hash)
          }
          stored.return()
          return absent
        })
      } catch {
        // A damaged file that cannot be replaced yet: some of its rows can still be read one at a time.
        return hashes.filter((hash) => read("has", hash) === undefined)
      }
    },
    /** How close each stored text is to `query`, as a function from its hash to a number, or undefined without a vector. */
    scores(query) {
      const closeness = (vector) => {
        let sum = 0
        for (let i = 0; i < query.length; i++) sum += query[i] * vector[i]
        return sum
      }
      try {
        const found = repairing(() => {
          const scores = new Map()
          for (const row of statements.all.iterate(model)) scores.set(row.text_hash, closeness(toFloat32(row.embedding)))
          return scores
        })
        return (hash) => found.get(hash)
      } catch {
        return (hash) => {
          const vector = vectorOf(hash)
          return vector === undefined ? undefined : closeness(vector)
        }
      }
    },
    /** Changes whenever a vector may have been added or lost, by this session or another. Null while a repair has no file open. */
    get version() {
      try {
        return `${replacements}:${db.version()}`
      } catch {
        // A damaged or closed file: the read that follows replaces or opens it.
        return null
      }
    },
    /** How often a damaged file was replaced since this store opened: vectors saved before that may be gone. */
    get replacements() {
      return replacements
    },
    /** Saves `[textHash, Float32Array]` pairs directly to SQLite. */
    save(entries) {
      immovable = false
      repairing(() => db.transaction(() => {
        for (const [hash, vector] of entries) statements.insert.run(model, hash, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength))
      })())
    },
    close() {
      db.close()
    },
  }
}

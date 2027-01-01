// Thin synchronous SQLite adapter over Node's built-in `node:sqlite`.
//
// Keeps the small subset of the `better-sqlite3` API Desk uses (`open`, `name`,
// `pragma`, `exec`, `prepare` with `run`/`get`/`all`/`iterate`/`pluck`,
// nested `transaction`, `close`) while suppressing Node 22's first-load
// ExperimentalWarning and normalizing `ERR_SQLITE_ERROR` errcodes to
// `SQLITE_*` codes.

import { createRequire } from "node:module"

const nodeRequire = createRequire(import.meta.url)

const SQLITE_ERROR_CODES = Object.freeze({
  5: "SQLITE_BUSY",
  6: "SQLITE_LOCKED",
  8: "SQLITE_READONLY",
  10: "SQLITE_IOERR",
  11: "SQLITE_CORRUPT",
  13: "SQLITE_FULL",
  14: "SQLITE_CANTOPEN",
  19: "SQLITE_CONSTRAINT",
  26: "SQLITE_NOTADB",
})

let cachedSqlite = null

export function loadNodeSqlite(load = nodeRequire) {
  if (load === nodeRequire && cachedSqlite !== null) return cachedSqlite
  const emitWarning = process.emitWarning
  process.emitWarning = () => {}
  try {
    const loaded = load("node:sqlite")
    if (load === nodeRequire) cachedSqlite = loaded
    return loaded
  } finally {
    process.emitWarning = emitWarning
  }
}

export function normalizeSqliteError(error) {
  if (error !== null && typeof error === "object" && error.code === "ERR_SQLITE_ERROR" && Number.isInteger(error.errcode)) {
    const mapped = SQLITE_ERROR_CODES[error.errcode & 0xff]
    if (mapped !== undefined) error.code = mapped
  }
  return error
}

function runSqlite(fn) {
  try {
    return fn()
  } catch (error) {
    throw normalizeSqliteError(error)
  }
}

function firstValue(row) {
  return Object.values(row)[0]
}

class Statement {
  constructor(stmt) {
    this._stmt = stmt
    this._plucked = false
  }

  pluck(toggle = true) {
    this._plucked = Boolean(toggle)
    return this
  }

  run(...params) {
    return runSqlite(() => this._stmt.run(...params))
  }

  get(...params) {
    const row = runSqlite(() => this._stmt.get(...params))
    if (row === undefined) return undefined
    return this._plucked ? firstValue(row) : Object.assign({}, row)
  }

  all(...params) {
    const rows = runSqlite(() => this._stmt.all(...params))
    return this._plucked ? rows.map(firstValue) : rows.map((row) => Object.assign({}, row))
  }

  *iterate(...params) {
    const iterator = runSqlite(() => this._stmt.iterate(...params))
    try {
      for (const row of iterator) {
        yield this._plucked ? firstValue(row) : Object.assign({}, row)
      }
    } catch (error) {
      throw normalizeSqliteError(error)
    }
  }
}

export default class Database {
  constructor(file, options = {}) {
    const { DatabaseSync } = loadNodeSqlite()
    this.name = file
    this._open = true
    this._txDepth = 0
    this._db = runSqlite(() => new DatabaseSync(file, options.readonly ? { readOnly: true } : {}))
  }

  get open() {
    return this._open
  }

  pragma(sql) {
    runSqlite(() => this._db.exec(`PRAGMA ${sql}`))
  }

  exec(sql) {
    runSqlite(() => this._db.exec(sql))
  }

  /** Changes whenever this connection or another one has written to the file. */
  version() {
    this._version ??= [this.prepare("PRAGMA data_version").pluck(), this.prepare("SELECT total_changes()").pluck()]
    return this._version.map((statement) => statement.get()).join(":")
  }

  prepare(sql) {
    return new Statement(runSqlite(() => this._db.prepare(sql)))
  }

  transaction(fn) {
    return (...args) => {
      const depth = this._txDepth
      const savepoint = `desk_sp_${depth}`
      // IMMEDIATE takes the write turn up front: a transaction that read first could not wait for another session's write.
      this.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`)
      this._txDepth = depth + 1
      try {
        const result = fn(...args)
        this._txDepth = depth
        this.exec(depth === 0 ? "COMMIT" : `RELEASE SAVEPOINT ${savepoint}`)
        return result
      } catch (error) {
        this._txDepth = depth
        try {
          this.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`)
        } catch {
          // SQLite may have already rolled back automatically (e.g., ON CONFLICT ROLLBACK, SQLITE_IOERR, SQLITE_CORRUPT).
        }
        throw error
      }
    }
  }

  close() {
    if (!this._open) return
    this._open = false
    runSqlite(() => this._db.close())
  }
}


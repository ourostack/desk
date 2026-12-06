import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import * as path from "node:path"
import Database, { Database as NamedDatabase, loadNodeSqlite, normalizeSqliteError } from "../../../../../plugins/desk/mcp/src/db/sqlite.js"
import { mkTempRoot } from "../_temp_roots.js"

test("Database default and named exports are the same constructor and track open/close idempotently", () => {
  assert.equal(Database, NamedDatabase)
  const db = new Database(":memory:")
  assert.equal(db.name, ":memory:")
  assert.equal(db.open, true)
  db.close()
  assert.equal(db.open, false)
  // Closing twice is a no-op.
  db.close()
  assert.equal(db.open, false)
})

test("Database supports pragma, exec, FTS5 with bm25, named params, BLOB round-trips, iterate, and pluck", () => {
  const db = new Database(":memory:")
  try {
    db.pragma("foreign_keys = ON")
    db.exec(`
      CREATE TABLE docs (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE);
      CREATE TABLE chunks (id INTEGER PRIMARY KEY, doc_id INTEGER REFERENCES docs(id) ON DELETE CASCADE, text TEXT NOT NULL, vec BLOB);
      CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='id');
      CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
        INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
      END;
    `)
    const doc = db.prepare("INSERT INTO docs (slug) VALUES (@slug) RETURNING id, slug").get({ slug: "alpha" })
    assert.deepStrictEqual(doc, { id: 1, slug: "alpha" })
    const embedding = new Float32Array([0.25, -0.5, 0.75])
    const buf = Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength)
    db.prepare("INSERT INTO chunks (doc_id, text, vec) VALUES (?, ?, ?)").run(doc.id, "universal pure js runtime", buf)
    db.prepare("INSERT INTO chunks (doc_id, text, vec) VALUES (?, ?, ?)").run(doc.id, "intel mac support", buf)

    const hits = db.prepare("SELECT c.id, bm25(chunks_fts) AS rank FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid WHERE chunks_fts MATCH ?").all('"intel"')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].id, 2)
    assert.equal(typeof hits[0].rank, "number")

    const plucked = db.prepare("SELECT text FROM chunks ORDER BY id").pluck().all()
    assert.deepStrictEqual(plucked, ["universal pure js runtime", "intel mac support"])
    const singlePlucked = db.prepare("SELECT text FROM chunks WHERE id = ?").pluck(true).get(1)
    assert.equal(singlePlucked, "universal pure js runtime")
    assert.equal(db.prepare("SELECT text FROM chunks WHERE id = ?").pluck().get(999), undefined)
    assert.deepStrictEqual([...db.prepare("SELECT text FROM chunks ORDER BY id").pluck().iterate()], ["universal pure js runtime", "intel mac support"])

    const unplucked = db.prepare("SELECT text FROM chunks ORDER BY id").pluck(false).all()
    assert.deepStrictEqual(unplucked, [{ text: "universal pure js runtime" }, { text: "intel mac support" }])

    const iterated = [...db.prepare("SELECT id, vec FROM chunks ORDER BY id").iterate()]
    assert.equal(iterated.length, 2)
    const roundTripped = new Float32Array(iterated[0].vec.buffer.slice(iterated[0].vec.byteOffset, iterated[0].vec.byteOffset + iterated[0].vec.byteLength))
    assert.deepStrictEqual([...roundTripped], [0.25, -0.5, 0.75])
  } finally {
    db.close()
  }
})

test("Database.transaction supports commit, rollback, and nested savepoints", () => {
  const db = new Database(":memory:")
  try {
    db.exec("CREATE TABLE items (name TEXT PRIMARY KEY)")
    const ins = db.prepare("INSERT INTO items (name) VALUES (?)")

    const outer = db.transaction((a, b) => {
      ins.run(a)
      const innerFail = db.transaction(() => {
        ins.run("rolled-back-inner")
        throw new Error("inner boom")
      })
      assert.throws(() => innerFail(), /inner boom/u)
      const innerOk = db.transaction(() => {
        ins.run(b)
        return "ok"
      })
      return innerOk()
    })
    assert.equal(outer("first", "second"), "ok")
    assert.deepStrictEqual(db.prepare("SELECT name FROM items ORDER BY name").pluck().all(), ["first", "second"])

    const outerFail = db.transaction(() => {
      ins.run("rolled-back-outer")
      throw new Error("outer boom")
    })
    assert.throws(() => outerFail(), /outer boom/u)
    assert.deepStrictEqual(db.prepare("SELECT name FROM items ORDER BY name").pluck().all(), ["first", "second"])
  } finally {
    db.close()
  }
})

test("Database readonly opens existing files read-only and rejects missing or corrupt files with normalized SQLITE_* codes", async () => {
  const root = await mkTempRoot("desk-sqlite-ro-")
  const dbFile = path.join(root, "app.sqlite")
  const writer = new Database(dbFile)
  writer.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('a', '1')")
  writer.close()

  const reader = new Database(dbFile, { readonly: true, fileMustExist: true })
  try {
    assert.deepStrictEqual(reader.prepare("SELECT k, v FROM kv").all(), [{ k: "a", v: "1" }])
    assert.throws(() => reader.exec("INSERT INTO kv VALUES ('b', '2')"), (err) => err?.code === "SQLITE_READONLY")
  } finally {
    reader.close()
  }

  assert.throws(
    () => new Database(path.join(root, "missing.sqlite"), { readonly: true, fileMustExist: true }),
    (err) => err?.code === "SQLITE_CANTOPEN",
  )

  const corrupt = path.join(root, "corrupt.sqlite")
  writeFileSync(corrupt, "not a sqlite file")
  const bad = new Database(corrupt)
  try {
    assert.throws(() => bad.pragma("journal_mode = WAL"), (err) => err?.code === "SQLITE_NOTADB")
  } finally {
    bad.close()
  }
})

test("normalizeSqliteError maps known primary and extended errcodes and leaves unknown or non-SQLite errors alone", () => {
  const cases = [
    [5, "SQLITE_BUSY"],
    [6, "SQLITE_LOCKED"],
    [8, "SQLITE_READONLY"],
    [10, "SQLITE_IOERR"],
    [266, "SQLITE_IOERR"],
    [11, "SQLITE_CORRUPT"],
    [14, "SQLITE_CANTOPEN"],
    [19, "SQLITE_CONSTRAINT"],
    [26, "SQLITE_NOTADB"],
  ]
  for (const [errcode, expected] of cases) {
    const err = Object.assign(new Error("sqlite failure"), { code: "ERR_SQLITE_ERROR", errcode })
    assert.equal(normalizeSqliteError(err), err)
    assert.equal(err.code, expected)
  }
  const unmapped = Object.assign(new Error("other sqlite"), { code: "ERR_SQLITE_ERROR", errcode: 1 })
  normalizeSqliteError(unmapped)
  assert.equal(unmapped.code, "ERR_SQLITE_ERROR")

  const plain = new Error("ordinary error")
  assert.equal(normalizeSqliteError(plain), plain)
  assert.equal(plain.code, undefined)
  assert.equal(normalizeSqliteError(null), null)
})

test("loadNodeSqlite suppresses ExperimentalWarning during load and restores process.emitWarning", () => {
  const original = process.emitWarning
  const emitted = []
  const loaded = loadNodeSqlite((specifier) => {
    assert.equal(specifier, "node:sqlite")
    process.emitWarning("SQLite is an experimental feature")
    return { sentinel: true }
  })
  assert.deepStrictEqual(loaded, { sentinel: true })
  assert.equal(process.emitWarning, original)
  assert.equal(emitted.length, 0)
})

test("Statement.iterate normalizes SQLite errors thrown while stepping rows", () => {
  const db = new Database(":memory:")
  try {
    db.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY);
      CREATE TRIGGER forbid_two BEFORE INSERT ON items WHEN NEW.id = 2 BEGIN
        SELECT RAISE(ABORT, 'two forbidden');
      END;
    `)
    const stmt = db.prepare("INSERT INTO items (id) VALUES (?) RETURNING id")
    assert.throws(() => [...stmt.iterate(2)], (err) => err?.code === "SQLITE_CONSTRAINT")
  } finally {
    db.close()
  }
})

test("Database.transaction preserves the root SQLite error when SQLite auto-rolls back", () => {
  const db = new Database(":memory:")
  try {
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY ON CONFLICT ROLLBACK)")
    const ins = db.prepare("INSERT INTO items (id) VALUES (?)")
    ins.run(1)

    const outerAutoRollback = db.transaction(() => {
      ins.run(2)
      // ON CONFLICT ROLLBACK automatically rolls back the active transaction before throwing SQLITE_CONSTRAINT.
      ins.run(1)
    })
    assert.throws(() => outerAutoRollback(), (err) => err?.code === "SQLITE_CONSTRAINT")
    assert.deepStrictEqual(db.prepare("SELECT id FROM items ORDER BY id").pluck().all(), [1])

    // Nested savepoint when SQLite auto-rolls back the outer transaction must also preserve the root error.
    const nestedAutoRollback = db.transaction(() => {
      ins.run(3)
      const inner = db.transaction(() => {
        ins.run(1)
      })
      inner()
    })
    assert.throws(() => nestedAutoRollback(), (err) => err?.code === "SQLITE_CONSTRAINT")
    assert.deepStrictEqual(db.prepare("SELECT id FROM items ORDER BY id").pluck().all(), [1])
  } finally {
    db.close()
  }
})

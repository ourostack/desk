// db/init.test.js — schema applies cleanly, the FTS5 table is present after
// openDb, and the chunks→chunks_fts trigger actually fires.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import * as path from "node:path"
import { promises as fs } from "node:fs"

import {
  openDb,
  closeDb,
} from "../../../../../plugins/desk/mcp/src/db/init.js"
import { mkTempRoot } from "../_temp_roots.js"

async function tmpRoot() {
  return mkTempRoot("desk-init-")
}

test("openDb creates parent .state dir + applies schema idempotently", async () => {
  const root = await tmpRoot()
  const db = openDb(root)
  try {
    // A second session opens the same file while the first has it open.
    assert.doesNotThrow(() => closeDb(openDb(root)))
    // .state dir got created.
    const stateDir = path.join(root, ".state")
    const stat = await fs.stat(stateDir)
    assert.ok(stat.isDirectory(), "expected <root>/.state to exist")
  } finally {
    closeDb(db)
  }
})

test("openDb installs all required tables (docs, chunks)", async () => {
  const root = await tmpRoot()
  const db = openDb(root)
  try {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','virtual') ORDER BY name")
      .all()
      .map((r) => r.name)
    for (const t of ["docs", "chunks"]) {
      assert.ok(rows.includes(t), `missing table ${t}; got: ${rows.join(", ")}`)
    }
  } finally {
    closeDb(db)
  }
})

test("FTS5 virtual table chunks_fts is queryable", async () => {
  const root = await tmpRoot()
  const db = openDb(root)
  try {
    // sqlite_master reports FTS5 as 'table' kind, but the underlying
    // shadow tables (chunks_fts_data etc.) confirm FTS5 wired up correctly.
    const shadow = db
      .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'chunks_fts%'")
      .all()
      .map((r) => r.name)
    assert.ok(
      shadow.includes("chunks_fts"),
      `expected chunks_fts; got: ${shadow.join(", ")}`,
    )
    // A bare MATCH query against an empty FTS table should return zero rows
    // (not error out).
    const hits = db.prepare("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ?").all("hello")
    assert.equal(hits.length, 0)
  } finally {
    closeDb(db)
  }
})

test("insert into chunks triggers a chunks_fts row via the AFTER INSERT trigger", async () => {
  const root = await tmpRoot()
  const db = openDb(root)
  try {
    const docId = db
      .prepare(
        "INSERT INTO docs (path, kind, hash, mtime) VALUES ('a.md','task','h',0) RETURNING id",
      )
      .get().id
    const chunkId = db
      .prepare(
        "INSERT INTO chunks (doc_id, chunk_index, text) VALUES (?, 0, 'hybrid retrieval makes search fast') RETURNING id",
      )
      .get(docId).id

    const hits = db
      .prepare("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH 'hybrid' ORDER BY rowid")
      .all()
    assert.ok(
      hits.some((r) => r.rowid === chunkId),
      `chunk inserted but not in FTS5 index; got hits=${JSON.stringify(hits)}`,
    )
  } finally {
    closeDb(db)
  }
})

test("closeDb is safe with no handle and on a handle already closed", async () => {
  const root = await mkTempRoot("desk-db-close-")
  closeDb(null)
  const db = openDb(root)
  closeDb(db)
  closeDb(db)
  assert.equal(db.open, false)
})

test("Desk copies with different redaction ledgers, or none, use different index files", async () => {
  const init = new URL("../../../../../plugins/desk/mcp/src/db/init.js", import.meta.url).href
  const roots = [await tmpRoot(), await tmpRoot()]
  await fs.mkdir(path.join(roots[1], "artifacts", "tombstones"), { recursive: true })
  await fs.writeFile(path.join(roots[1], "artifacts", "tombstones", "tombstones.jsonl"), "{}\n")
  const names = roots.map((root) => execFileSync(process.execPath, ["--input-type=module", "-e", `import { indexDbPath } from ${JSON.stringify(init)}; process.stdout.write(indexDbPath("state"))`], {
    encoding: "utf8", env: { ...process.env, DESK_PLUGIN_ROOT: root },
  }))
  for (const name of names) assert.match(name, /desk-index-[0-9a-f]{12}\.sqlite$/u)
  assert.notEqual(names[0], names[1])
})

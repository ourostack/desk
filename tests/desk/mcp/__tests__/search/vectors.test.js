import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { openVectorStore, vectorsDbPath } from "../../../../../plugins/desk/mcp/src/search/vectors.js"
import { mkTempRoot } from "../_temp_roots.js"

test("vectors are kept by text hash and model, survive reopening, and the first write wins", async () => {
  const stateDir = path.join(await mkTempRoot("desk-vectors-"), ".state")
  assert.equal(vectorsDbPath(stateDir), path.join(stateDir, "desk-vectors.sqlite"))
  const store = openVectorStore(stateDir, "model-a")
  store.save([["hash-1", new Float32Array([1, 0])], ["hash-2", new Float32Array([0, 1])]])
  store.save([["hash-1", new Float32Array([5, 5])]])
  store.close()
  const reopened = openVectorStore(stateDir, "model-a")
  assert.equal(reopened.vectors.size, 2)
  assert.equal(reopened.vectors.has("hash-1"), true)
  assert.equal(reopened.vectors.has("missing"), false)
  assert.equal(reopened.vectors.get("missing"), undefined)
  assert.deepEqual([...reopened.vectors.keys()].sort(), ["hash-1", "hash-2"])
  assert.deepEqual([...reopened.vectors.get("hash-1")], [1, 0])
  reopened.close()
  const other = openVectorStore(stateDir, "model-b")
  assert.equal(other.vectors.size, 0)
  other.close()
})

test("opening a large vector store does not eagerly load all embeddings into JS ArrayBuffers (#2308)", async () => {
  const stateDir = path.join(await mkTempRoot("desk-vectors-bounded-"), ".state")
  const seed = openVectorStore(stateDir, "model-a")
  const batch = []
  for (let i = 0; i < 4000; i += 1) {
    const v = new Float32Array(256)
    v[i % 256] = 1
    batch.push([`hash-${i}`, v])
  }
  seed.save(batch)
  seed.close()
  const before = process.memoryUsage().arrayBuffers
  const reopened = openVectorStore(stateDir, "model-a")
  const delta = process.memoryUsage().arrayBuffers - before
  assert.equal(reopened.vectors.size, 4000)
  assert.equal(reopened.vectors.has("hash-3999"), true)
  assert.equal(reopened.vectors.get("hash-3999").length, 256)
  // 4000 * 1024 bytes would be ~4 MB if eagerly copied into JS; SQLite-backed open allocates ~0 bytes in ArrayBuffers.
  assert.ok(delta < 1_000_000, `expected bounded ArrayBuffer growth on open, got ${delta} bytes`)
  reopened.close()
})

test("a damaged vectors file is moved aside and a fresh one is started; other open failures are thrown", async () => {
  const stateDir = path.join(await mkTempRoot("desk-vectors-corrupt-"), ".state")
  mkdirSync(stateDir, { recursive: true })
  const file = vectorsDbPath(stateDir)
  writeFileSync(file, "this is not a database, it is long enough to have a header".repeat(20))
  writeFileSync(`${file}-wal`, "")
  const store = openVectorStore(stateDir, "model-a", { now: () => 7 })
  assert.equal(store.vectors.size, 0)
  store.save([["hash-1", new Float32Array([1, 0])]])
  store.close()
  assert.match(readFileSync(`${file}.corrupt-7`, "utf8"), /not a database/u)
  assert.equal(existsSync(`${file}.corrupt-7-wal`), true)
  const again = openVectorStore(stateDir, "model-a")
  assert.equal(again.vectors.size, 1)
  again.close()

  const blocked = path.join(await mkTempRoot("desk-vectors-dir-"), ".state")
  mkdirSync(vectorsDbPath(blocked), { recursive: true })
  assert.throws(() => openVectorStore(blocked, "model-a"), (error) => error.code !== "SQLITE_NOTADB")
})

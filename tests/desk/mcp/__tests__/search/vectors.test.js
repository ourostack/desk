import { test } from "node:test"
import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import * as path from "node:path"
import Database from "../../../../../plugins/desk/mcp/src/db/sqlite.js"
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
  assert.equal(reopened.vectors.has("hash-1"), true)
  assert.equal(reopened.vectors.has("missing"), false)
  assert.equal(reopened.vectors.get("missing"), undefined)
  assert.deepEqual([...reopened.vectors.get("hash-2")], [0, 1])
  assert.deepEqual([...reopened.vectors.get("hash-1")], [1, 0])
  reopened.close()
  const other = openVectorStore(stateDir, "model-b")
  assert.equal(other.vectors.has("hash-1"), false)
  other.close()
})

test("the texts with no vector and every text's score come from one read each, for this model only", async () => {
  const stateDir = path.join(await mkTempRoot("desk-vectors-set-"), ".state")
  const other = openVectorStore(stateDir, "model-b")
  other.save([["c", new Float32Array([9, 9])]])
  const store = openVectorStore(stateDir, "model-a")
  store.save([["d", new Float32Array([3, 4])], ["b", new Float32Array([1, 2])], ["z", new Float32Array([0, 1])]])
  assert.deepEqual(store.missing(["a", "b", "c", "d", "e"]), ["a", "c", "e"])
  assert.deepEqual(store.missing([]), [])
  const scoreOf = store.scores(new Float32Array([2, 1]))
  assert.deepEqual(["a", "b", "c", "d"].map(scoreOf), [undefined, 4, undefined, 10])

  const before = store.version
  assert.equal(store.version, before)
  other.save([["e", new Float32Array([1, 1])]])
  assert.notEqual(store.version, before, "another session's save is noticed")
  other.close()
  store.close()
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
  assert.equal(store.vectors.has("hash-1"), false)
  store.save([["hash-1", new Float32Array([1, 0])]])
  store.close()
  assert.match(readFileSync(`${file}.corrupt-7`, "utf8"), /not a database/u)
  assert.equal(existsSync(`${file}.corrupt-7-wal`), true)
  const again = openVectorStore(stateDir, "model-a")
  assert.equal(again.vectors.has("hash-1"), true)
  again.close()

  const blocked = path.join(await mkTempRoot("desk-vectors-dir-"), ".state")
  mkdirSync(vectorsDbPath(blocked), { recursive: true })
  assert.throws(() => openVectorStore(blocked, "model-a"), (error) => error.code !== "SQLITE_NOTADB")
})

// A store of 400 vectors, with every page after `from` damaged.
async function damagedStore(from) {
  const stateDir = path.join(await mkTempRoot("desk-vectors-pages-"), ".state")
  const hashes = Array.from({ length: 400 }, (_, i) => `hash-${i}`)
  const seed = openVectorStore(stateDir, "model-a")
  seed.save(hashes.map((hash) => [hash, new Float32Array(256)]))
  seed.close()
  const file = vectorsDbPath(stateDir)
  const bytes = readFileSync(file)
  writeFileSync(file, bytes.fill(0xff, Math.floor(bytes.length / 4096 * from) * 4096))
  return { stateDir, hashes, file }
}

// Windows refuses to move a file another session has open; the next test covers what happens then.
test("damage found after opening starts one fresh file, which every session with the store open moves to", { skip: process.platform === "win32" }, async () => {
  const { stateDir, hashes, file } = await damagedStore(0.05)
  const stores = [7, 8].map((time) => openVectorStore(stateDir, "model-a", { now: () => time }))
  for (const store of stores) for (const hash of hashes) store.vectors.has(hash)
  stores[0].save([["hash-new", new Float32Array([1, 0])]])
  assert.deepEqual([...stores[1].vectors.get("hash-new")], [1, 0])
  stores.forEach((store) => store.close())
  assert.deepEqual([7, 8].map((time) => existsSync(`${file}.corrupt-${time}`)), [true, false])
})

test("a damaged file that cannot be moved aside keeps serving the vectors that are still readable, and a later save replaces it", async (t) => {
  const { stateDir, hashes, file } = await damagedStore(0.9)
  const store = openVectorStore(stateDir, "model-a", { now: () => 7 })
  t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("the file is open"), { code: "EBUSY" }) })
  syncBuiltinESMExports()
  const allowMoves = () => { t.mock.restoreAll(); syncBuiltinESMExports() }
  t.after(allowMoves)
  const read = () => hashes.filter((hash) => store.vectors.get(hash) !== undefined).length
  const first = read()
  assert.ok(first > 0 && first < 400, `expected some readable vectors, got ${first}`)
  assert.equal(read(), first)
  assert.throws(() => store.save([["hash-new", new Float32Array([1, 0])]]), { code: "SQLITE_CORRUPT" })
  assert.equal(read(), first)
  const scoreOf = store.scores(new Float32Array([1, 0]))
  assert.equal(hashes.filter((hash) => scoreOf(hash) !== undefined).length, first)
  assert.deepEqual(store.missing([...hashes].sort()), hashes.filter((hash) => !store.vectors.has(hash)).sort())
  assert.equal(existsSync(`${file}.corrupt-7`), false)

  allowMoves()
  store.save([["hash-new", new Float32Array([1, 0])]])
  assert.deepEqual([...store.vectors.get("hash-new")], [1, 0])
  assert.equal(existsSync(`${file}.corrupt-7`), true)
  store.close()
})

test("a repair that cannot open the new file yet opens it at the next read", async (t) => {
  const { stateDir } = await damagedStore(0.05)
  const store = openVectorStore(stateDir, "model-a")
  const exec = Database.prototype.exec
  const busy = t.mock.method(Database.prototype, "exec", function (sql) {
    if (sql.startsWith("CREATE TABLE")) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
    return exec.call(this, sql)
  })
  assert.equal(store.vectors.get("hash-200"), undefined)
  assert.ok(busy.mock.callCount() > 0)
  busy.mock.restore()
  store.save([["hash-new", new Float32Array([1, 0])]])
  assert.deepEqual([...store.vectors.get("hash-new")], [1, 0])
  store.close()
})

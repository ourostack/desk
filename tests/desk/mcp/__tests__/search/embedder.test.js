import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { once } from "node:events"
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs"
import fsPromises from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import * as path from "node:path"
import { loadEmbedder, MODEL, tokenize } from "../../../../../plugins/desk/mcp/src/search/embedder.js"
import { mkTempRoot } from "../_temp_roots.js"
import { fixtureModel } from "./_model_fixture.js"

const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0)

test("the real model is pinned to a revision and both of its files to SHA-256 hashes", () => {
  assert.match(MODEL.url, /^https:\/\/huggingface\.co\/minishlab\/potion-base-8M\/resolve\/[0-9a-f]{40}$/)
  assert.deepEqual(Object.keys(MODEL.files).sort(), ["model.safetensors", "tokenizer.json"])
  for (const hash of Object.values(MODEL.files)) assert.match(hash, /^[0-9a-f]{64}$/)
})

test("tokenize lowercases, strips accents, splits punctuation and Chinese characters, and drops unknown words", () => {
  const { vocab } = fixtureModel()
  const id = (word) => vocab.get(word)
  // "café" loses its accent, so it no longer matches the vocabulary's accented entry.
  assert.deepEqual(tokenize("The CAR,soup cafe\u0301!", vocab), [id("the"), id("car"), id(","), id("soup")])
  assert.deepEqual(tokenize("Cars repair", vocab), [id("car"), id("##s"), id("re"), id("##pair")])
  assert.deepEqual(tokenize("zzz 汉 soup\u0000garden", vocab), [id("soup"), id("garden")])
  assert.deepEqual(tokenize("car".repeat(40), vocab), [])
})

test("a model is downloaded once, checked against its hashes, and read from disk afterwards", async () => {
  const stateDir = await mkTempRoot("desk-embedder-")
  const fixture = fixtureModel()
  const first = await loadEmbedder({ stateDir, fetch: fixture.fetch, model: fixture.model })
  assert.equal(first.id, "fixture/model@1")
  assert.equal(fixture.requests.length, 2)
  const again = await loadEmbedder({ stateDir, fetch: () => assert.fail("no download expected"), model: fixture.model })
  const car = again.embed("car")
  assert.ok(Math.abs(dot(car, car) - 1) < 1e-6)
  assert.ok(dot(again.embed("automobile notes"), car) > 0.9)
  assert.ok(dot(again.embed("soup"), car) < 0.1)
  assert.deepEqual([...again.embed("unknownword")], [0, 0, 0, 0])
  assert.ok(existsSync(path.join(stateDir, "embedding-model", "fixture-model-1", "model.safetensors")))
})

test("a damaged model file is downloaded again", async () => {
  const stateDir = await mkTempRoot("desk-embedder-")
  const fixture = fixtureModel()
  const dir = path.join(stateDir, "embedding-model", "fixture-model-1")
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "tokenizer.json"), "damaged")
  await loadEmbedder({ stateDir, fetch: fixture.fetch, model: fixture.model })
  assert.equal(readFileSync(path.join(dir, "tokenizer.json"), "utf8"), fixture.files["tokenizer.json"].toString("utf8"))
})

test("vectors are read from disk when a text needs them, and a file changed since it was checked is an error instead of a wrong vector (#3918)", async () => {
  const stateDir = await mkTempRoot("desk-embedder-")
  const fixture = fixtureModel()
  const loaded = await loadEmbedder({ stateDir, fetch: fixture.fetch, model: fixture.model })
  const car = loaded.embed("car")
  const file = path.join(stateDir, "embedding-model", "fixture-model-1", "model.safetensors")
  writeFileSync(file, Buffer.alloc(readFileSync(file).length))
  utimesSync(file, new Date(1_000_000), new Date(1_000_000))
  assert.deepEqual(loaded.embed("car"), car, "a vector already read is kept")
  assert.throws(() => loaded.embed("garden"), { code: "embedder_file_changed" }, "other contents of the same length")
  const again = await loadEmbedder({ stateDir, fetch: fixture.fetch, model: fixture.model })
  assert.ok(Math.hypot(...again.embed("garden")) > 0.99, "the next load repairs the file")
  truncateSync(file, 200)
  assert.throws(() => again.embed("car"), { code: "embedder_file_changed" })
})

test("a session keeps embedding after another installs its own identical copy", async () => {
  const stateDir = await mkTempRoot("desk-embedder-")
  const fixture = fixtureModel()
  const file = path.join(stateDir, "embedding-model", "fixture-model-1", "model.safetensors")
  const installAgain = () => {
    writeFileSync(`${file}.other`, fixture.files["model.safetensors"])
    renameSync(`${file}.other`, file)
  }
  const loaded = await loadEmbedder({ stateDir, fetch: fixture.fetch, model: fixture.model })
  installAgain()
  assert.ok(Math.hypot(...loaded.embed("garden")) > 0.99)
  installAgain()
  assert.ok(Math.hypot(...loaded.embed("soup")) > 0.99)
})

test("a download uses the copy another session installed meanwhile", async () => {
  const stateDir = await mkTempRoot("desk-embedder-")
  const fixture = fixtureModel()
  const otherSessionFinishes = async (url) => {
    const name = path.posix.basename(url)
    writeFileSync(path.join(stateDir, "embedding-model", "fixture-model-1", name), fixture.files[name])
    return fixture.fetch(url)
  }
  const loaded = await loadEmbedder({ stateDir, fetch: otherSessionFinishes, model: fixture.model, rename: () => assert.fail("no replacement expected") })
  assert.ok(Math.hypot(...loaded.embed("car")) > 0.99)
})

test("a model file that is refused is closed again", async () => {
  const stateDir = await mkTempRoot("desk-embedder-")
  const fixture = fixtureModel()
  const loaded = await loadEmbedder({ stateDir, fetch: fixture.fetch, model: fixture.model })
  const file = path.join(stateDir, "embedding-model", "fixture-model-1", "model.safetensors")
  rmSync(file)
  mkdirSync(file)
  const nextDescriptor = () => {
    const fd = openSync(path.join(path.dirname(file), "tokenizer.json"), "r")
    closeSync(fd)
    return fd
  }
  const before = nextDescriptor()
  assert.throws(() => loaded.embed("garden"))
  assert.equal(nextDescriptor(), before)
})

test("a download damaged on its way to disk is refused", async () => {
  const stateDir = await mkTempRoot("desk-embedder-")
  const fixture = fixtureModel()
  const damaging = async (partial, file) => writeFileSync(file, Buffer.alloc(readFileSync(partial).length))
  await assert.rejects(loadEmbedder({ stateDir, fetch: fixture.fetch, model: fixture.model, rename: damaging }), { code: "embedder_run_it_again_to_download" })
})

test("a table shorter than its header says is an error instead of a vector of zeros", async () => {
  const header = Buffer.from(JSON.stringify({ embeddings: { shape: [2, 2], data_offsets: [0, 16] } }))
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(header.length))
  const files = { "tokenizer.json": Buffer.from(JSON.stringify({ model: { vocab: { a: 0, b: 1 } } })), "model.safetensors": Buffer.concat([length, header, Buffer.alloc(8)]) }
  const model = { id: "fixture/short@1", url: "https://models.invalid/short", files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, createHash("sha256").update(bytes).digest("hex")])) }
  const loaded = await loadEmbedder({ stateDir: await mkTempRoot("desk-embedder-"), model, fetch: async (url) => new Response(files[path.posix.basename(url)]) })
  assert.throws(() => loaded.embed("b"), { code: "embedder_file_cut_short" })
})

test("a text with more word pieces than are kept in memory embeds the same", async () => {
  const words = Array.from({ length: 5000 }, (_, i) => `w${i}`)
  const table = Float32Array.from(words.flatMap((_, i) => [i + 1, 1]))
  const tokenizer = Buffer.from(JSON.stringify({ model: { vocab: Object.fromEntries(words.map((word, i) => [word, i])) } }))
  const header = Buffer.from(JSON.stringify({ embeddings: { shape: [words.length, 2], data_offsets: [0, table.byteLength] } }))
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(header.length))
  const files = { "tokenizer.json": tokenizer, "model.safetensors": Buffer.concat([length, header, Buffer.from(table.buffer)]) }
  const model = { id: "fixture/many@1", url: "https://models.invalid/many", files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, createHash("sha256").update(bytes).digest("hex")])) }
  const loaded = await loadEmbedder({ stateDir: await mkTempRoot("desk-embedder-"), model, fetch: async (url) => new Response(files[path.posix.basename(url)]) })
  const sum = [words.length * (words.length + 1) / 2, words.length]
  const norm = Math.hypot(...sum)
  for (let pass = 0; pass < 2; pass++) {
    const vector = loaded.embed(words.join(" "))
    assert.ok(Math.abs(vector[0] - sum[0] / norm) < 1e-6 && Math.abs(vector[1] - sum[1] / norm) < 1e-6)
  }
})

test("a session that may not replace a file another session is reading uses that session's copy", async () => {
  const stateDir = await mkTempRoot("desk-embedder-")
  const dir = path.join(stateDir, "embedding-model", "fixture-model-1")
  const fixture = fixtureModel()
  const refused = () => Object.assign(new Error("file in use"), { code: "EEXIST" })
  const otherSessionFinishedFirst = async (partial, file) => { writeFileSync(file, readFileSync(partial)); throw refused() }
  const loaded = await loadEmbedder({ stateDir, fetch: fixture.fetch, model: fixture.model, rename: otherSessionFinishedFirst })
  assert.ok(Math.hypot(...loaded.embed("car")) > 0.99)
  assert.deepEqual(readdirSync(dir).sort(), ["model.safetensors", "tokenizer.json"])
  writeFileSync(path.join(dir, "model.safetensors"), "damaged")
  await assert.rejects(loadEmbedder({ stateDir, fetch: fixture.fetch, model: fixture.model, rename: async () => { throw refused() } }), { code: "EEXIST" })
})

test("one of two downloads at once can stop without breaking the other, and a killed one's leftovers are removed", async () => {
  const stateDir = await mkTempRoot("desk-embedder-")
  const dir = path.join(stateDir, "embedding-model", "fixture-model-1")
  mkdirSync(dir, { recursive: true })
  const [killed, underWay] = ["model.safetensors.1.partial", "model.safetensors.2.partial"]
  for (const name of [killed, underWay]) writeFileSync(path.join(dir, name), "half")
  utimesSync(path.join(dir, killed), new Date(0), new Date(0))
  const fixture = fixtureModel()
  const stopping = new AbortController()
  let started
  const writing = new Promise((resolve) => { started = resolve })
  let stopped
  const otherStopped = new Promise((resolve) => { stopped = resolve })
  const held = (after) => async (url) => {
    const { body } = await fixture.fetch(url)
    return { ok: true, body: (async function* () { yield* body; await after() })() }
  }
  const first = loadEmbedder({ stateDir, model: fixture.model, fetch: held(async () => { started(); await otherStopped }) })
  await writing
  const second = loadEmbedder({ stateDir, model: fixture.model, signal: stopping.signal, fetch: held(async () => stopping.abort(new Error("closed"))) })
  await assert.rejects(second, /closed/)
  stopped()
  assert.ok(Math.hypot(...(await first).embed("car")) > 0.99)
  assert.deepEqual(readdirSync(dir).sort(), ["model.safetensors", underWay, "tokenizer.json"])
  // One left by a process killed within the hour goes at a later start, when nothing needs downloading.
  utimesSync(path.join(dir, underWay), new Date(0), new Date(0))
  await loadEmbedder({ stateDir, model: fixture.model, fetch: () => assert.fail("no download expected") })
  assert.deepEqual(readdirSync(dir).sort(), ["model.safetensors", "tokenizer.json"])
})

test("a failed or tampered download is refused", async () => {
  const stateDir = await mkTempRoot("desk-embedder-")
  const fixture = fixtureModel()
  await assert.rejects(loadEmbedder({ stateDir, model: fixture.model, fetch: async () => ({ ok: false, status: 503 }) }),
    /downloading tokenizer\.json failed with HTTP 503/)
  await assert.rejects(loadEmbedder({ stateDir, model: fixture.model, fetch: async () => new Response(new Uint8Array(4)) }),
    /does not match its pinned hash/)
  assert.deepEqual(readdirSync(path.join(stateDir, "embedding-model", "fixture-model-1")), [], "no part of a refused download is left behind")
})

test("loadEmbedder supports both 4-byte aligned and unaligned safetensors embedding offsets", async () => {
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
  const base = fixtureModel()
  const tokBytes = base.files["tokenizer.json"]
  const raw = base.files["model.safetensors"]
  const headerLen = Number(raw.readBigUInt64LE(0))
  const headerText = raw.subarray(8, 8 + headerLen).toString("utf8")
  const payload = raw.subarray(8 + headerLen)
  for (const pad of [0, 1]) {
    let paddedHeader = headerText
    while ((8 + Buffer.byteLength(paddedHeader, "utf8")) % 4 !== pad) paddedHeader += " "
    const headerBuf = Buffer.from(paddedHeader, "utf8")
    const lenBuf = Buffer.alloc(8)
    lenBuf.writeBigUInt64LE(BigInt(headerBuf.length))
    const weights = Buffer.concat([lenBuf, headerBuf, payload])
    const model = {
      id: `fixture/align-${pad}@1`,
      url: "https://example.invalid/align",
      files: { "tokenizer.json": sha(tokBytes), "model.safetensors": sha(weights) },
    }
    const stateDir = await mkTempRoot(`desk-embedder-align-${pad}-`)
    const loaded = await loadEmbedder({
      stateDir,
      model,
      fetch: async (url) => new Response(url.endsWith("tokenizer.json") ? tokBytes : weights),
    })
    assert.ok(Math.abs(dot(loaded.embed("car"), loaded.embed("car")) - 1) < 1e-6)
  }
})

test("loadEmbedder passes its AbortSignal to fetch and stops before writing when aborted", async () => {
  const fixture = fixtureModel()
  const modelDir = (stateDir) => path.join(stateDir, "embedding-model", "fixture-model-1")

  const alreadyAborted = new AbortController()
  alreadyAborted.abort(new Error("already cancelled"))
  await assert.rejects(
    loadEmbedder({ stateDir: await mkTempRoot("desk-embedder-abort-pre-"), model: fixture.model, signal: alreadyAborted.signal, fetch: () => assert.fail("aborted load must not fetch") }),
    /already cancelled/,
  )

  const midFetch = new AbortController()
  let receivedSignal = null
  let fetchEntered
  const entered = new Promise((resolve) => { fetchEntered = resolve })
  const midDir = await mkTempRoot("desk-embedder-abort-mid-")
  const pending = loadEmbedder({
    stateDir: midDir,
    model: fixture.model,
    signal: midFetch.signal,
    fetch: (_url, options) => new Promise((_resolve, reject) => {
      receivedSignal = options?.signal ?? null
      fetchEntered()
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })
    }),
  })
  await entered
  assert.equal(receivedSignal, midFetch.signal)
  midFetch.abort(new Error("closed during download"))
  await assert.rejects(pending, /closed during download/)
  assert.deepEqual(readdirSync(modelDir(midDir)), [])

  // Even if a fetch implementation ignores the signal, aborting while the body arrives leaves no file behind.
  const postFetch = new AbortController()
  const postDir = await mkTempRoot("desk-embedder-abort-post-")
  await assert.rejects(
    loadEmbedder({
      stateDir: postDir,
      model: fixture.model,
      signal: postFetch.signal,
      fetch: async (url) => {
        const res = await fixture.fetch(url)
        return { ok: true, body: (async function* () { postFetch.abort(new Error("aborted during body")); yield* res.body })() }
      },
    }),
    /aborted during body/,
  )
  assert.deepEqual(readdirSync(modelDir(postDir)), [])

  // A live, non-aborted signal completes normally and caches both files.
  const liveDir = await mkTempRoot("desk-embedder-signal-ok-")
  const loaded = await loadEmbedder({ stateDir: liveDir, model: fixture.model, fetch: fixture.fetch, signal: new AbortController().signal })
  assert.equal(loaded.id, "fixture/model@1")
  assert.ok(existsSync(path.join(modelDir(liveDir), "model.safetensors")))
})

const modelDirOf = (stateDir) => path.join(stateDir, "embedding-model", "fixture-model-1")
const WEIGHTS = "model.safetensors"

// A local server for the made-up model. It answers `Range` as the real one does unless `ranges` is false, and sends at most `budget` bytes of the vectors per connection, then goes quiet (or, with `drop`, hangs up). With `drop: "clean"` it hangs up without ever having said how much was coming.
async function slowServer(t, { budget = Infinity, ranges = true, drop = false } = {}) {
  const fixture = fixtureModel()
  const asked = []
  const limits = { budget }
  const waiting = []
  const server = createServer((request, response) => {
    const name = path.posix.basename(request.url)
    const bytes = fixture.files[name]
    const from = ranges ? Number(/^bytes=(\d+)-$/u.exec(request.headers.range ?? "")?.[1] ?? 0) : 0
    if (name === WEIGHTS) asked.push(request.headers.range ?? "all")
    if (from > 0 && from >= bytes.length) return response.writeHead(416, { "content-range": `bytes */${bytes.length}` }).end()
    if (drop === "clean") response.useChunkedEncodingByDefault = false
    response.writeHead(from > 0 ? 206 : 200, { ...(drop === "clean" ? { connection: "close" } : { "content-length": bytes.length - from }), ...(from > 0 ? { "content-range": `bytes ${from}-${bytes.length - 1}/${bytes.length}` } : {}) })
    if (name !== WEIGHTS || bytes.length - from <= limits.budget) return response.end(bytes.subarray(from))
    response.write(bytes.subarray(from, from + limits.budget), () => {
      if (drop === "clean") response.end()
      else if (drop) response.destroy()
      waiting.splice(0).forEach((resolve) => resolve(from + limits.budget))
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  const sizes = Object.fromEntries(Object.entries(fixture.files).map(([name, bytes]) => [name, bytes.length]))
  const model = { ...fixture.model, sizes, url: `http://127.0.0.1:${server.address().port}` }
  return { model, files: fixture.files, asked, limits, sent: () => new Promise((resolve) => waiting.push(resolve)) }
}

const partsOf = (dir) => existsSync(dir) ? readdirSync(dir).filter((name) => /\.(partial|paused)$/u.test(name)) : []

// One Desk server that is stopped, as an idle one is, once it has written all the slow server gave it.
async function untilIdleStop(stateDir, server) {
  const stop = new AbortController()
  const sent = server.sent()
  const loading = loadEmbedder({ stateDir, model: server.model, signal: stop.signal })
  loading.catch(() => {})
  const reached = await sent
  const dir = modelDirOf(stateDir)
  for (const end = Date.now() + 10_000; Date.now() < end && !partsOf(dir).some((name) => name.endsWith(".partial") && statSync(path.join(dir, name)).size >= reached);) await new Promise((resolve) => setTimeout(resolve, 2))
  stop.abort(new Error("idle stop"))
  await assert.rejects(loading, /idle stop/u)
}

test("a download longer than the idle time goes on where the last server stopped, and finishes (#4477)", async (t) => {
  const stateDir = await mkTempRoot("desk-embedder-slow-")
  const server = await slowServer(t)
  const size = server.files[WEIGHTS].length
  server.limits.budget = Math.ceil(size / 4)
  for (let stop = 1; stop <= 3; stop += 1) {
    await untilIdleStop(stateDir, server)
    assert.equal(existsSync(path.join(modelDirOf(stateDir), WEIGHTS)), false, "an incomplete file is never in place")
    assert.equal(partsOf(modelDirOf(stateDir)).length, 1, "one part is kept, not one per stop")
  }
  const loaded = await loadEmbedder({ stateDir, model: server.model, signal: AbortSignal.timeout(10_000) })
  assert.ok(Math.hypot(...loaded.embed("car")) > 0.99)
  assert.deepEqual(server.asked, ["all", ...[1, 2, 3].map((n) => `bytes=${n * server.limits.budget}-`)])
  assert.deepEqual(readdirSync(modelDirOf(stateDir)).sort(), [WEIGHTS, "tokenizer.json"])
  assert.deepEqual(readFileSync(path.join(modelDirOf(stateDir), WEIGHTS)), server.files[WEIGHTS])
})

test("a connection that hangs up midway loses nothing it sent (#4477)", async (t) => {
  const stateDir = await mkTempRoot("desk-embedder-drop-")
  const server = await slowServer(t, { drop: true })
  server.limits.budget = Math.ceil(server.files[WEIGHTS].length / 2)
  await assert.rejects(loadEmbedder({ stateDir, model: server.model }))
  assert.ok(Math.hypot(...(await loadEmbedder({ stateDir, model: server.model })).embed("car")) > 0.99)
  assert.equal(server.asked.length, 2)
})

test("a part left by a killed server is used while it is fresh, without taking it from a server that may still be writing (#4477)", async (t) => {
  const stateDir = await mkTempRoot("desk-embedder-killed-")
  const server = await slowServer(t)
  const dir = modelDirOf(stateDir)
  mkdirSync(dir, { recursive: true })
  const left = path.join(dir, `${WEIGHTS}.other.partial`)
  writeFileSync(left, server.files[WEIGHTS].subarray(0, 100))
  await loadEmbedder({ stateDir, model: server.model })
  assert.deepEqual(server.asked, ["bytes=100-"])
  assert.equal(statSync(left).size, 100)
})

test("a kept part that is damaged, too long or already whole never gives a wrong model (#4477)", async (t) => {
  for (const [what, part, tries, asked] of [
    ["damaged", (bytes) => Buffer.alloc(100, 7).fill(bytes.subarray(0, 1), 0, 1), 2, ["bytes=100-", "all"]],
    ["too long", (bytes) => Buffer.concat([bytes, Buffer.from("more")]), 1, null],
    ["already whole", (bytes) => bytes, 1, []],
  ]) {
    const stateDir = await mkTempRoot("desk-embedder-part-")
    const server = await slowServer(t)
    const dir = modelDirOf(stateDir)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, `${WEIGHTS}.other.paused`), part(server.files[WEIGHTS]))
    for (let i = 1; i < tries; i += 1) await assert.rejects(loadEmbedder({ stateDir, model: server.model }), /does not match its pinned hash/u, what)
    assert.ok(Math.hypot(...(await loadEmbedder({ stateDir, model: server.model })).embed("car")) > 0.99, what)
    assert.deepEqual(asked === null ? server.asked.at(-1) : server.asked, asked ?? "all", what)
    assert.deepEqual(readdirSync(dir).sort(), [WEIGHTS, "tokenizer.json"], what)
  }
})

test("a server that ignores the request for the rest sends the whole file, which is used from its start (#4477)", async (t) => {
  const stateDir = await mkTempRoot("desk-embedder-whole-")
  const server = await slowServer(t, { ranges: false })
  const dir = modelDirOf(stateDir)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, `${WEIGHTS}.other.paused`), server.files[WEIGHTS].subarray(0, 100))
  await loadEmbedder({ stateDir, model: server.model })
  assert.deepEqual(readFileSync(path.join(dir, WEIGHTS)), server.files[WEIGHTS])
  assert.deepEqual(readdirSync(dir).sort(), [WEIGHTS, "tokenizer.json"])
})

test("a download goes on from its part however long ago that was left (#4477)", async (t) => {
  for (const ending of ["paused", "partial"]) {
    const stateDir = await mkTempRoot("desk-embedder-old-")
    const server = await slowServer(t)
    const dir = modelDirOf(stateDir)
    mkdirSync(dir, { recursive: true })
    const left = path.join(dir, `${WEIGHTS}.other.${ending}`)
    writeFileSync(left, server.files[WEIGHTS].subarray(0, 100))
    const daysAgo = Date.now() / 1000 - 3 * 86_400
    utimesSync(left, daysAgo, daysAgo)
    await loadEmbedder({ stateDir, model: server.model })
    assert.deepEqual(server.asked, ["bytes=100-"], ending)
    assert.deepEqual(readdirSync(dir).sort(), [WEIGHTS, "tokenizer.json"], ending)
  }
})

test("a connection that closes early without an error loses nothing it sent (#4477)", async (t) => {
  const stateDir = await mkTempRoot("desk-embedder-clean-")
  const server = await slowServer(t, { drop: "clean" })
  server.limits.budget = Math.ceil(server.files[WEIGHTS].length / 3)
  for (let i = 0; i < 2; i += 1) await assert.rejects(loadEmbedder({ stateDir, model: server.model }), { code: "embedder_run_it_again_to_go_on" })
  await loadEmbedder({ stateDir, model: server.model })
  assert.deepEqual(server.asked, ["all", ...[1, 2].map((n) => `bytes=${n * server.limits.budget}-`)])
})

test("a part another server pauses while this one is choosing is neither missed nor removed (#4477)", async (t) => {
  for (const [shorter, asked] of [[false, ["bytes=150-"]], [true, ["bytes=50-", "bytes=150-"]]]) {
    const stateDir = await mkTempRoot("desk-embedder-race-")
    const server = await slowServer(t)
    const dir = modelDirOf(stateDir)
    mkdirSync(dir, { recursive: true })
    const longer = path.join(dir, `${WEIGHTS}.longer.partial`)
    writeFileSync(longer, server.files[WEIGHTS].subarray(0, 150))
    if (shorter) writeFileSync(path.join(dir, `${WEIGHTS}.shorter.paused`), server.files[WEIGHTS].subarray(0, 50))
    const { stat } = fsPromises
    const looking = t.mock.method(fsPromises, "stat", (file, ...rest) => {
      if (file === longer && existsSync(longer)) renameSync(longer, longer.replace(/partial$/u, "paused"))
      return stat(file, ...rest)
    })
    syncBuiltinESMExports()
    try {
      if (shorter) {
        server.limits.budget = 10
        await untilIdleStop(stateDir, server)
        server.limits.budget = Infinity
      }
      await loadEmbedder({ stateDir, model: server.model })
    } finally {
      looking.mock.restore()
      syncBuiltinESMExports()
    }
    assert.deepEqual(server.asked, asked)
  }
})

test("a network's sign-in page is never kept as the start of the model, and costs no earlier part (#4477)", async (t) => {
  const page = "<html><body>Sign in to use this network</body></html>"
  for (const headers of [{ "content-type": "text/html; charset=utf-8" }, { "content-length": String(page.length) }]) {
    for (const [kept, asked] of [[0, "all"], [100, "bytes=100-"]]) {
      const stateDir = await mkTempRoot("desk-embedder-sign-in-")
      const server = await slowServer(t)
      const dir = modelDirOf(stateDir)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, "tokenizer.json"), server.files["tokenizer.json"])
      if (kept > 0) writeFileSync(path.join(dir, `${WEIGHTS}.other.paused`), server.files[WEIGHTS].subarray(0, kept))
      const signIn = async () => ({ ok: true, status: 200, headers: new Headers(headers), body: new Blob([page]).stream() })
      await assert.rejects(loadEmbedder({ stateDir, model: server.model, fetch: signIn }), { code: "embedder_check_network_sign_in" })
      await loadEmbedder({ stateDir, model: server.model })
      assert.deepEqual(server.asked, [asked])
    }
  }
})

// The model's folder with its tokenizer in place, and the first bytes of its vectors left by earlier servers: `{ name: length }`.
async function folderWithParts(server, parts) {
  const stateDir = await mkTempRoot("desk-embedder-parts-")
  const dir = modelDirOf(stateDir)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "tokenizer.json"), server.files["tokenizer.json"])
  for (const [name, length] of Object.entries(parts)) writeFileSync(path.join(dir, `${WEIGHTS}.${name}`), server.files[WEIGHTS].subarray(0, length))
  return { stateDir, dir }
}

// Runs `run` while one call of node:fs/promises is replaced by `replacement(original)`.
async function withFileCall(t, name, replacement, run) {
  const mocked = t.mock.method(fsPromises, name, replacement(fsPromises[name]))
  syncBuiltinESMExports()
  try {
    return await run()
  } finally {
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
}

test("an error answer to the request for the rest keeps the part, even when its connection is already broken (#4477)", async (t) => {
  const server = await slowServer(t)
  const { stateDir } = await folderWithParts(server, { "other.paused": 100 })
  const broken = { cancel: async () => { throw new Error("connection reset") } }
  const unavailable = async () => ({ ok: false, status: 503, headers: new Headers(), body: broken })
  await assert.rejects(loadEmbedder({ stateDir, model: server.model, fetch: unavailable }), /failed with HTTP 503/u)
  await loadEmbedder({ stateDir, model: server.model })
  assert.deepEqual(server.asked, ["bytes=100-"])
})

test("an answer with another part of the file than was asked for is not used (#4477)", async (t) => {
  for (const headers of [{}, { "content-range": "bytes 50-149/150" }]) {
    const server = await slowServer(t)
    const { stateDir, dir } = await folderWithParts(server, { "other.paused": 100 })
    const otherPart = async (url, options) => options.headers.range ? new Response("another part", { status: 206, headers }) : fetch(url, options)
    await loadEmbedder({ stateDir, model: server.model, fetch: otherPart })
    assert.deepEqual(server.asked, ["all"])
    assert.deepEqual(readFileSync(path.join(dir, WEIGHTS)), server.files[WEIGHTS])
  }
})

test("a compressed answer is not refused for its length, which counts the compressed bytes (#4477)", async (t) => {
  const server = await slowServer(t)
  const { stateDir, dir } = await folderWithParts(server, {})
  const compressed = async () => new Response(server.files[WEIGHTS], { headers: { "content-encoding": "gzip", "content-length": "10" } })
  await loadEmbedder({ stateDir, model: server.model, fetch: compressed })
  assert.deepEqual(readFileSync(path.join(dir, WEIGHTS)), server.files[WEIGHTS])
})

test("when another server takes the longest part first, the next longest is used (#4477)", async (t) => {
  const server = await slowServer(t)
  const { stateDir, dir } = await folderWithParts(server, { "longer.paused": 150, "shorter.paused": 50 })
  const taken = path.join(dir, `${WEIGHTS}.longer.paused`)
  await withFileCall(t, "utimes", (utimes) => async (file, ...times) => {
    if (file === taken) rmSync(taken)
    return utimes(file, ...times)
  }, () => loadEmbedder({ stateDir, model: server.model }))
  assert.deepEqual(server.asked, ["bytes=50-"])
})

test("a shorter part that cannot be removed does not stop the download (#4477)", async (t) => {
  const server = await slowServer(t)
  const { stateDir, dir } = await folderWithParts(server, { "longer.paused": 150, "shorter.paused": 50 })
  const held = path.join(dir, `${WEIGHTS}.shorter.paused`)
  await withFileCall(t, "rm", (rm) => async (file, ...rest) => {
    if (file === held) throw Object.assign(new Error("held open"), { code: "EPERM" })
    return rm(file, ...rest)
  }, () => loadEmbedder({ stateDir, model: server.model }))
  assert.deepEqual(server.asked, ["bytes=150-"])
  assert.ok(existsSync(path.join(dir, WEIGHTS)))
})

test("a full disk gets back the space the part took (#4477)", async (t) => {
  const server = await slowServer(t)
  const { stateDir, dir } = await folderWithParts(server, { "other.paused": 100 })
  await withFileCall(t, "open", (open) => async (...args) => {
    const handle = await open(...args)
    handle.write = async () => { throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" }) }
    return handle
  }, () => assert.rejects(loadEmbedder({ stateDir, model: server.model }), { code: "ENOSPC" }))
  assert.deepEqual(readdirSync(dir), ["tokenizer.json"])
})

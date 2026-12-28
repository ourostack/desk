// Meaning-based search embeds text with a small static embedding model (Model2Vec potion-base-8M, MIT licence), run here
// in plain JavaScript: a text's vector is the average of its word pieces' vectors, so no neural network, native code or
// service is needed. The model's two files are downloaded once, at a pinned revision, into the desk's state folder.
import { createHash, randomUUID } from "node:crypto"
import { closeSync, openSync, readSync } from "node:fs"
import { mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises"
import * as path from "node:path"
import { renameWithRetryAsync, retryBusy } from "../util/rename-retry.js"

const REVISION = "bf8b056651a2c21b8d2565580b8569da283cab23"
export const MODEL = Object.freeze({
  id: `minishlab/potion-base-8M@${REVISION.slice(0, 8)}`,
  url: `https://huggingface.co/minishlab/potion-base-8M/resolve/${REVISION}`,
  files: Object.freeze({
    "tokenizer.json": "e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50",
    "model.safetensors": "f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2",
  }),
})

// How many word pieces' vectors stay in memory (1 KB each). Common words repeat, so embedding a whole desk rarely rereads one.
const ROWS_KEPT = 4096
// A partial download untouched for this long belongs to a process that was killed.
const ABANDONED_MS = 60 * 60_000
// Opening the vectors blocks the server, so a file Windows holds busy is tried this often (75 ms of waiting in all).
const OPEN_ATTEMPTS = 3

// Hashes a file through one small buffer, so checking the 30 MB of vectors does not hold them.
async function fileSha256(file, signal) {
  const handle = await open(file)
  try {
    const hash = createHash("sha256")
    const buffer = Buffer.allocUnsafe(256 * 1024)
    for (;;) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, 0, buffer.length)
      if (bytesRead === 0) return hash.digest("hex")
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    await handle.close()
  }
}

async function isWhole(file, expected, signal) {
  try {
    return await fileSha256(file, signal) === expected
  } catch {
    return false
  }
}

async function removeAbandoned(dir) {
  for (const name of await readdir(dir)) {
    const file = path.join(dir, name)
    try {
      if (name.endsWith(".partial") && Date.now() - (await stat(file)).mtimeMs > ABANDONED_MS) await rm(file)
    } catch { /* another session removed it first */ }
  }
}

// The path of a model file in `dir`, downloading it first when it is missing or does not match its pinned hash.
async function modelFile(dir, name, { model, fetchImpl, signal, rename }) {
  signal?.throwIfAborted()
  const file = path.join(dir, name)
  if (await isWhole(file, model.files[name], signal)) return file
  signal?.throwIfAborted()
  const response = await fetchImpl(`${model.url}/${name}`, signal ? { signal } : undefined)
  if (!response.ok) throw Object.assign(new Error(`Run it again to retry the download: downloading ${name} failed with HTTP ${response.status}`), { code: "embedder_run_it_again_to_retry" })
  const partial = `${file}.${randomUUID()}.partial`
  try {
    // Written as it arrives, so the 30 MB of vectors are never held in memory.
    const hash = createHash("sha256")
    const handle = await open(partial, "wx")
    try {
      for await (const chunk of response.body) {
        signal?.throwIfAborted()
        hash.update(chunk)
        await handle.writeFile(chunk)
      }
    } finally {
      await handle.close()
    }
    signal?.throwIfAborted()
    if (hash.digest("hex") !== model.files[name]) throw Object.assign(new Error(`Run it again to download a fresh copy: downloaded ${name} does not match its pinned hash`), { code: "embedder_run_it_again_to_download" })
    try {
      await renameWithRetryAsync(partial, file, { rename })
    } catch (error) {
      // Windows refuses to replace a file another session is reading. That session's copy is as good as this one when it matches.
      if (!await isWhole(file, model.files[name], signal)) throw error
    }
  } finally {
    await rm(partial, { force: true })
  }
  return file
}

// Fills `bytes` from `position`. A file cut short since it was checked must not give a vector of zeros.
function fill(fd, bytes, position) {
  if (readSync(fd, bytes, 0, bytes.byteLength, position) !== bytes.byteLength) {
    throw Object.assign(new Error("Run it again to download a fresh copy: the search model's file was cut short"), { code: "embedder_file_cut_short" })
  }
  return bytes
}

function readHeader(file) {
  const fd = openSync(file, "r")
  try {
    const length = Number(fill(fd, Buffer.alloc(8), 0).readBigUInt64LE(0))
    return { length, ...JSON.parse(fill(fd, Buffer.alloc(length), 8).toString("utf8")) }
  } finally {
    closeSync(fd)
  }
}

/** Opens the model in `<stateDir>/embedding-model/`, downloading it on first use. Resolves to `{ id, embed(text) }`. The vectors stay on disk and `embed` reads the ones a text needs, because holding all of them took about 70 MB for as long as a card was being indexed. `embed` throws when the file is gone or cut short. */
export async function loadEmbedder(options) {
  const { stateDir, fetch: fetchImpl, model, signal, rename } = { fetch: globalThis.fetch, model: MODEL, ...options }
  const dir = path.join(stateDir, "embedding-model", model.id.replace(/[/@]/g, "-"))
  signal?.throwIfAborted()
  await mkdir(dir, { recursive: true })
  await removeAbandoned(dir)
  const tokenizer = JSON.parse(await readFile(await modelFile(dir, "tokenizer.json", { model, fetchImpl, signal, rename }), "utf8"))
  const file = await modelFile(dir, "model.safetensors", { model, fetchImpl, signal, rename })
  const { length: headerLength, embeddings } = readHeader(file)
  const dimension = embeddings.shape[1]
  const start = 8 + headerLength + embeddings.data_offsets[0]
  const vocab = new Map(Object.entries(tokenizer.model.vocab))
  const rows = new Map()
  return { id: model.id, dimension, embed: (text) => embedWith(text, { vocab, file, start, dimension, rows }) }
}

function embedWith(text, { vocab, file, start, dimension, rows }) {
  const vector = new Float32Array(dimension)
  let fd = null
  try {
    for (const id of tokenize(text, vocab)) {
      let row = rows.get(id)
      if (row === undefined) {
        fd ??= retryBusy(() => openSync(file, "r"), { attempts: OPEN_ATTEMPTS })
        row = fill(fd, new Float32Array(dimension), start + id * dimension * 4)
        if (rows.size >= ROWS_KEPT) rows.clear()
        rows.set(id, row)
      }
      for (let i = 0; i < dimension; i++) vector[i] += row[i]
    }
  } finally {
    if (fd !== null) closeSync(fd)
  }
  // Averaging then normalizing equals normalizing the sum.
  let norm = 0
  for (let i = 0; i < dimension; i++) norm += vector[i] * vector[i]
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < dimension; i++) vector[i] /= norm
  return vector
}

// BERT's uncased tokenizer, as the model's tokenizer.json describes it: lowercase, strip accents, split on whitespace
// and punctuation (Chinese characters stand alone), then split each word into the longest word pieces in the vocabulary.
// Unknown words are dropped, as Model2Vec does.
const PUNCTUATION = /[\p{P}!-/:-@[-`{-~]/u
const CJK = /[一-鿿㐀-䶿\u{20000}-\u{2A6DF}\u{2A700}-\u{2B73F}\u{2B740}-\u{2B81F}\u{2B820}-\u{2CEAF}豈-﫿\u{2F800}-\u{2FA1F}]/u

export function tokenize(text, vocab) {
  const normalized = String(text).toLowerCase().normalize("NFD").replace(/\p{Mn}/gu, "")
  const ids = []
  for (const word of normalized.split(/[\s\p{Cc}]+/u)) {
    let piece = ""
    for (const char of word) {
      if (PUNCTUATION.test(char) || CJK.test(char)) {
        wordPieces(piece, vocab, ids)
        wordPieces(char, vocab, ids)
        piece = ""
      } else {
        piece += char
      }
    }
    wordPieces(piece, vocab, ids)
  }
  return ids
}

function wordPieces(word, vocab, ids) {
  if (word.length === 0 || word.length > 100) return
  const found = []
  for (let start = 0; start < word.length;) {
    let end = word.length
    let id
    while (end > start) {
      id = vocab.get(start > 0 ? `##${word.slice(start, end)}` : word.slice(start, end))
      if (id !== undefined) break
      end -= 1
    }
    if (end === start) return
    found.push(id)
    start = end
  }
  ids.push(...found)
}

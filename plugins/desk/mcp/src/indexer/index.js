// index.js — builds the exact-word search index.
//
// Lists the desk's documents and reads only those whose size or modification
// time differs from the index, a batch at a time, so a rebuild holds little in
// memory. The index file is shared by every session on the desk: each batch is
// one short transaction, any session may run it at any time, and running it
// twice changes nothing. Section vectors are not made here; the search engine
// (src/search/engine.js) embeds sections by their text_hash in the background.

import { statSync } from "node:fs"
import { openDb, closeDb } from "../db/init.js"
import { isTombstoned, loadTombstoneLedger } from "../artifacts/tombstones.js"
import { describeFiles, isArchived, listFiles, populateFileUpdatedAt } from "./discover.js"
import { readGitTimestampContextAsync } from "../desk/freshness.js"
import { chunkBody } from "./chunk.js"
import { chunkTextHash } from "./text-hash.js"

// Documents read at a time, and written in one transaction.
const BATCH = 500
const WRITE = 50
const BUSY_WAIT_MS = 3000

/**
 * Run the indexer against `deskRoot` and return a summary.
 *
 * @param {string} deskRoot
 * @param {object} [opts]
 * @param {object} [opts.db] — reuse an already-open DB handle (the search engine's).
 * @param {string} [opts.dbPath] — override DB path (tests).
 * @param {object} [opts.tombstones] — `{ pluginRoot }` whose redaction ledger keeps documents out of the index.
 * @param {Iterable<string>} [opts.changed] — look at these desk-relative paths only, not the whole desk.
 * @param {boolean} [opts.activeOnly] — leave the archive and its indexed rows alone.
 * @param {boolean} [opts.reread] — read every document, even one whose size and time match the index.
 * @param {boolean} [opts.strict] — reject when a file cannot be read, instead of leaving it out.
 * @param {(listed: Set<string>) => void} [opts.onActive] — called with the listed paths once every document outside the archive is in.
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ docs_indexed: number, docs_skipped: number,
 *                     docs_removed: number, docs_tombstoned: number,
 *                     chunks_inserted: number }>}
 */
export async function rebuildIndex(deskRoot, opts = {}) {
  const ownsDb = !opts.db
  const db = opts.db ?? openDb(deskRoot, { dbPath: opts.dbPath })

  const summary = {
    docs_indexed: 0,
    docs_skipped: 0,
    docs_removed: 0,
    docs_tombstoned: 0,
    chunks_inserted: 0,
  }

  try {
    throwIfAborted(opts.signal)
    const read = { signal: opts.signal, strict: opts.strict === true }
    const tombstones = await loadTombstoneLedger({ pluginRoot: opts.tombstones?.pluginRoot })
    const scope = opts.activeOnly ? " WHERE is_archived = 0" : ""
    const known = new Map(db.prepare(`SELECT path, hash, mtime, size, updated_at FROM docs${scope}`).all().map((row) => [row.path, row]))
    const files = await listFiles(deskRoot, { ...read, changed: opts.changed, activeOnly: opts.activeOnly })
    const found = new Set(files.map((file) => file.path))
    const gone = [...(opts.changed ?? known.keys())].filter((rel) => !found.has(rel))
    const stale = []
    const undated = []
    for (const file of files) {
      const row = known.get(file.path)
      if (opts.reread || !matches(row, file)) stale.push(file)
      else {
        summary.docs_skipped += 1
        // Dated by its modification time, for want of a commit then: Git may have one by now.
        if (!opts.changed && row.updated_at === new Date(row.mtime).toISOString()) undated.push({ ...row, frontmatter_updated: null })
      }
    }
    // One look at Git dates the whole desk, instead of one for every batch.
    if (stale.length > BATCH) read.gitContext = await readGitTimestampContextAsync(deskRoot, stale.map((file) => file.path))
    const stored = db.prepare("SELECT mtime, size FROM docs WHERE path = ?")
    const newest = db.prepare("SELECT MAX(id) FROM chunks").pluck()
    // All of a transaction's new sections at once: FTS5 writes its pending terms out after every statement, so a row at a time costs twice the whole build.
    const makeSearchable = db.prepare("INSERT INTO chunks_fts(rowid, text) SELECT id, text FROM chunks WHERE id > ?")
    const remove = db.prepare("DELETE FROM docs WHERE path = ? AND mtime = ? AND size = ?")
    // Only the row this run saw is dropped: another session may have indexed a newer copy since.
    const drop = (rel) => {
      const row = known.get(rel)
      if (row) summary.docs_removed += Number(remove.run(rel, row.mtime, row.size).changes)
    }
    // The archive is most of an old desk, and few searches ask for it.
    const archived = (file) => isArchived(file.path)
    for (const [group, done] of [[stale.filter((file) => !archived(file)), opts.onActive], [stale.filter(archived)]]) {
      while (group.length > 0 || gone.length > 0) {
        // Sessions that start together read the same desk: a document another one has indexed by now is not read again.
        const batch = group.splice(0, BATCH).filter((file) => {
          if (opts.reread || !matches(stored.get(file.path), file)) return true
          summary.docs_skipped += 1
          return false
        })
        const docs = new Map((await describeFiles(deskRoot, batch, read)).map((doc) => [doc.path, doc]))
        do {
          const files = batch.splice(0, WRITE)
          await write(db, opts.signal, () => {
            const before = newest.get() ?? 0
            gone.splice(0).forEach(drop)
            for (const file of files) {
              const rel = file.path
              const doc = docs.get(rel)
              if (doc && isTombstoned(tombstones, doc)) summary.docs_tombstoned += 1
              if (!doc || isTombstoned(tombstones, doc)) {
                drop(rel)
                continue
              }
              if ((!opts.reread && matches(stored.get(rel), file)) || changedSince(file)) {
                summary.docs_skipped += 1
                continue
              }
              indexOneDoc(db, doc, summary)
              summary.docs_indexed += 1
            }
            makeSearchable.run(before)
          })
          // A tool call beside the build reads its files between two transactions, not after the batch.
          await new Promise((resolve) => setImmediate(resolve))
        } while (batch.length > 0)
      }
      done?.(found)
    }
    await populateFileUpdatedAt(deskRoot, undated, opts.signal)
    const dated = undated.filter((doc) => doc.updated_at !== known.get(doc.path).updated_at)
    if (dated.length > 0) {
      const date = db.prepare("UPDATE docs SET updated_at = ? WHERE path = ? AND mtime = ? AND size = ?")
      await write(db, opts.signal, () => dated.forEach((doc) => date.run(doc.updated_at, doc.path, doc.mtime, doc.size)))
    }
  } finally {
    if (ownsDb) closeDb(db)
  }

  return summary
}

// One short transaction. While another session is writing, it waits its turn without holding up this server's other work.
async function write(db, signal, work) {
  const giveUp = Date.now() + BUSY_WAIT_MS
  for (;;) {
    throwIfAborted(signal)
    try {
      return db.transaction(work)()
    } catch (error) {
      if (error.code !== "SQLITE_BUSY" || Date.now() > giveUp) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 80))
  }
}

const matches = (row, file) => row?.mtime === file.mtimeMs && row.size === file.size

// The file was read before the write transaction began: if it has changed, the next run reads it, and a newer copy another session indexed meanwhile stays.
function changedSince(file) {
  const now = statSync(file.absPath, { throwIfNoEntry: false })
  return now?.mtimeMs !== file.mtimeMs || now.size !== file.size
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return
  const err = new Error("operation aborted")
  err.name = "AbortError"
  throw err
}

function indexOneDoc(db, doc, summary) {
  const chunks = chunkBody(doc.body).map((chunk) => ({ ...chunk, text_hash: chunkTextHash(chunk.text) }))

  const row = db.prepare(
    `INSERT INTO docs (path, kind, track, task_slug, status, schema_version,
                       created_at, updated_at, snapshot_date, log_entries, hash, mtime, size, is_archived, frontmatter)
     VALUES (@path, @kind, @track, @task_slug, @status, @schema_version,
             @created_at, @updated_at, @snapshot_date, @log_entries, @hash, @mtime, @size, @is_archived, @frontmatter)
     ON CONFLICT(path) DO UPDATE SET
       kind=excluded.kind,
       track=excluded.track,
       task_slug=excluded.task_slug,
       status=excluded.status,
       schema_version=excluded.schema_version,
       created_at=excluded.created_at,
       updated_at=excluded.updated_at,
       snapshot_date=excluded.snapshot_date,
       log_entries=excluded.log_entries,
       hash=excluded.hash,
       mtime=excluded.mtime,
       size=excluded.size,
       is_archived=excluded.is_archived,
       frontmatter=excluded.frontmatter
     RETURNING id`,
  ).get({
    path: doc.path,
    kind: doc.kind,
    track: doc.track,
    task_slug: doc.task_slug,
    status: doc.status,
    schema_version: doc.schema_version,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
    snapshot_date: doc.snapshot_date ?? null,
    log_entries: doc.log_entries?.length ? JSON.stringify(doc.log_entries) : null,
    hash: doc.hash,
    mtime: doc.mtime,
    size: doc.size,
    is_archived: doc.is_archived ? 1 : 0,
    frontmatter: JSON.stringify(doc.frontmatter),
  })
  const docId = row.id

  // Replace only the sections that changed. A row is kept when every stored
  // field matches, so an append to a long card writes one row instead of
  // rewriting them all. The triggers on the chunks table keep chunks_fts in sync.
  const stored = new Map()
  const deleteChunk = db.prepare("DELETE FROM chunks WHERE id = ?")
  for (const old of db.prepare("SELECT * FROM chunks WHERE doc_id = ? ORDER BY id").all(docId)) {
    if (stored.has(old.chunk_index)) deleteChunk.run(old.id)
    else stored.set(old.chunk_index, old)
  }

  const insertChunk = db.prepare(
    `INSERT INTO chunks (doc_id, chunk_index, text_hash, text, heading, start_offset, end_offset)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const c of chunks) {
    const old = stored.get(c.index)
    stored.delete(c.index)
    if (old && sameChunk(old, c)) continue
    if (old) deleteChunk.run(old.id)
    insertChunk.run(docId, c.index, c.text_hash, c.text, c.heading, c.start_offset, c.end_offset)
    summary.chunks_inserted += 1
  }
  for (const old of stored.values()) deleteChunk.run(old.id)
}

function sameChunk(row, chunk) {
  return row.text_hash === chunk.text_hash &&
    row.text === chunk.text &&
    row.heading === chunk.heading &&
    row.start_offset === chunk.start_offset &&
    row.end_offset === chunk.end_offset
}

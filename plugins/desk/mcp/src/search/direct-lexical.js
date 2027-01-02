import Database from "../db/sqlite.js"
import { describeFiles, listFiles, taskTrack } from "../indexer/discover.js"
import { readGitTimestampContextAsync } from "../desk/freshness.js"
import { chunkBody } from "../indexer/chunk.js"
import { isTombstoned, loadTombstoneLedger } from "../artifacts/tombstones.js"
import { deskPluginRoot } from "../package-metadata.js"
import { buildFtsQuery, indexedSearch, indexedTimeline, matchingSection } from "../tools/search.js"

// Visit tracks and their archives, but no other task folders. Match directory entries, never join a query to a path.
function taskFolders(slug, person) {
  return dir => {
    if (person && dir === "desks") return true
    const parts = dir.split("/")
    if (person) {
      if (parts[0] !== "desks") return false
      parts.splice(0, 2)
    }
    if (parts[0] === "_archive") parts.shift()
    if (parts[0]?.startsWith("_")) return false
    if (parts[1] === "_archive") parts.splice(1, 1)
    return parts.length <= 1 || (parts.length === 2 && parts[1] === slug)
  }
}

// Keep source bodies for one batch (or one larger document), not the entire checkout. Resolve dates once
// so a desk with thousands of undated notes still takes just one Git log and status.
async function* batches(deskRoot, options) {
  const { snapshot, taskSlug } = options
  const listed = snapshot?.files ?? await listFiles(deskRoot, options)
  const files = taskSlug ? listed.filter(({ path }) => {
    const parts = path.split("/")
    return parts.at(-2) === taskSlug && ["task.md", "log.md"].includes(parts.at(-1))
  }) : listed
  const gitContext = snapshot?.gitContext ?? (taskSlug ? undefined : await readGitTimestampContextAsync(deskRoot, files.map(file => file.path), options))
  // Each fetched batch starts one Git process, so group more of those small files together.
  const maxBytes = snapshot ? 4 * 1024 * 1024 : 256 * 1024
  const maxFiles = snapshot ? 1024 : 64
  for (let start = 0; start < files.length;) {
    let end = start + 1, bytes = files[start].size
    while (end < files.length && bytes + files[end].size <= maxBytes && end - start < maxFiles) bytes += files[end++].size
    const batch = files.slice(start, end)
    snapshot?.read(batch)
    yield await describeFiles(deskRoot, batch, { ...options, gitContext })
    if (snapshot) for (const file of batch) delete file.content
    start = end
  }
}

// File-only queries return one section per document. Do not build a second full-text copy of a desk:
// keep its best evidence for this request and the card metadata used to rank it. FTS still checks the match.
function candidateChunks(body, terms, byName) {
  const chunks = chunkBody(body)
  if (terms === null) return chunks.slice(0, 1)
  const best = matchingSection(chunks, terms, byName)
  return best ? [best] : []
}

// Skip parsing files that cannot contribute a hit. Keep task and log metadata for freshness, and let
// the tokenizer decide about diacritics and compound terms rather than dropping those candidates.
function possibleMatch(terms) {
  const wanted = [...terms]
  return (rel, raw) => {
    if (/(?:^|\/)(?:task|log)\.md$/u.test(rel) || /[^\x00-\x7f]/u.test(raw)) return true
    const lower = raw.toLowerCase()
    return wanted.some(term => term.includes("_") || lower.includes(term))
  }
}

/**
 * Read the desk's files afresh into a disposable in-memory corpus and search it with the same FTS5 tokenizer, BM25 and
 * query serialization as the search engine. Serves searches made before the session's search engine has started.
 * Recovery opts into strict discovery; ordinary pre-engine searches keep tolerant reads.
 */
export async function directLexicalSearch({ deskRoot, query, filters, scope, limit, now, signal, kind, from, to, coverageFirst }, { strict = false, person, shortlist = false, snapshot, local } = {}) {
  signal?.throwIfAborted()
  const slug = (kind === "lexical" || kind === "task") && String(query).trim()
  const taskSlug = kind === "task" ? slug : null
  const tombstones = await loadTombstoneLedger({ pluginRoot: deskPluginRoot() })
  const terms = String(query ?? "").trim() ? new Set(buildFtsQuery(query).terms.map(term => term.toLowerCase())) : null
  let unmatched = 0
  const possible = shortlist && terms ? possibleMatch(terms) : null
  const contextOnly = new Set()
  const includeRaw = (rel, raw) => {
    if (local && !local(rel, raw)) {
      // An unchanged card or log can still explain a local hit, including a hold at cancellation.
      if (!/(?:^|\/)(?:task|log)\.md$/u.test(rel)) return false
      contextOnly.add(rel)
    }
    return !possible || possible(rel, raw) || (unmatched++, false)
  }
  const db = new Database(":memory:")
  try {
    db.exec(`
      CREATE TABLE docs (
        id INTEGER PRIMARY KEY, path TEXT, kind TEXT, track TEXT, task_slug TEXT,
        status TEXT, updated_at TEXT, snapshot_date TEXT, log_entries TEXT, is_archived INTEGER, frontmatter TEXT
      );
      CREATE TABLE chunks (
        id INTEGER PRIMARY KEY, doc_id INTEGER, chunk_index INTEGER, text TEXT, heading TEXT
      );
      CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='id');
    `)
    const addDoc = db.prepare("INSERT INTO docs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    const addChunk = db.prepare("INSERT INTO chunks (doc_id, chunk_index, text, heading) VALUES (?, ?, ?, ?)")
    let id = 0
    const addBatch = db.transaction(documents => {
      for (const doc of documents) {
        signal?.throwIfAborted()
        if (isTombstoned(tombstones, doc)) continue
        const encodedLogEntries = doc.log_entries?.length ? JSON.stringify(doc.log_entries) : null
        addDoc.run(++id, doc.path, doc.kind, doc.track, doc.task_slug, doc.status,
          doc.updated_at, doc.snapshot_date ?? null, encodedLogEntries, Number(doc.is_archived), JSON.stringify(doc.frontmatter))
        if (contextOnly.has(doc.path)) continue
        const byName = slug && taskTrack(doc.path, slug, person)
        const chunks = shortlist ? candidateChunks(doc.body, terms, byName) : chunkBody(doc.body)
        if (possible && !chunks.length) unmatched++
        for (const [index, chunk] of chunks.entries()) {
          addChunk.run(id, index, chunk.text, chunk.heading)
        }
      }
    })
    const descend = taskSlug && taskFolders(taskSlug, person)
    for await (const documents of batches(deskRoot, { signal, strict, person, includeRaw, snapshot, taskSlug, descend })) addBatch(documents)
    // BM25 judges how rare a word is by the sections it can see. Among matches alone, the word they share looks worthless and "my"
    // outranks it, so each file without a match counts too, as a section of average length (some six characters a word).
    const { size } = db.prepare("SELECT avg(length(text)) AS size FROM chunks").get()
    if (size) db.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO chunks (text) SELECT ? FROM n WHERE i <= ?")
      .run(unmatched, "x ".repeat(Math.ceil(size / 6)), unmatched)
    if (terms !== null && !taskSlug) db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES ('rebuild')")
    signal?.throwIfAborted()
    const search = kind === "timeline" ? indexedTimeline : indexedSearch
    const result = await search({
      deskRoot, db, input: { query, filters, scope, limit, from, to, coverageFirst, kind }, opts: { now }, contextOnly, person,
    })
    signal?.throwIfAborted()
    return result
  } finally {
    db.close()
  }
}

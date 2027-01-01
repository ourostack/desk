// Desk search, inside the MCP server process. The exact-word index (`.state/desk-index-*.sqlite`) and the section vectors
// (`.state/desk-vectors.sqlite`) are files every session on the desk shares, so a session holds neither in memory. The
// index takes in only what changed when the desk changes; vectors are filled in the background, a small batch at a time.
// Every search answers at once: meaning-based recall adds exact-word matches for whatever is not embedded yet, and says so
// in one sentence.
import { existsSync, watch as watchNative, realpathSync, rmSync, statSync } from "node:fs"
import { stat } from "node:fs/promises"
import * as path from "node:path"
import { openDb, closeDb, indexDbPath } from "../db/init.js"
import { rebuildIndex } from "../indexer/index.js"
import { isArchived } from "../indexer/discover.js"
import { deskPluginRoot } from "../package-metadata.js"
import { enrichSearchRow, indexedSearch, indexedTimeline, loadTaskContext, makeSnippet, MAX_LIMIT, passesScope } from "../tools/search.js"
import { loadEmbedder, MODEL } from "./embedder.js"
import { openVectorStore } from "./vectors.js"
import { removeGoneWorktreeSearch, removeOldIndex } from "./old-index.js"
import { directLexicalSearch } from "./direct-lexical.js"
import { scopedSearch } from "./files-router.js"
import { ANSWER_WITHIN_MS } from "./read-files.js"
import { needsMember } from "../desk/read-desks.js"
import { Worker } from "node:worker_threads"

// ERR_INVALID_STATE: another search met a damaged index and closed it while this one was reading it.
function recoverableIndexFailure(error) {
  return /^(?:SQLITE_(?:BUSY|LOCKED|IOERR|CORRUPT|FULL)(?:_[A-Z0-9]+)*|SQLITE_NOTADB|ERR_INVALID_STATE)$/u.test(error?.code ?? "")
}

const TIDY_SOURCE = `
  const { workerData } = require("node:worker_threads")
  Promise.all([import(workerData.ignore), import(workerData.guard)]).then(([ignore, guard]) => {
    ignore.ensureDeskIgnores(workerData.root)
    guard.ensureCardGuard(workerData.root)
  })
`

// Resolves when the worker is done; a worker that fails leaves things as they were, as both steps do on their own.
function tidyRepository(root) {
  return new Promise((resolve) => {
    const worker = new Worker(TIDY_SOURCE, {
      eval: true,
      workerData: {
        root,
        ignore: new URL("../util/desk-ignores.js", import.meta.url).href,
        guard: new URL("../desk/card-commit-guard.js", import.meta.url).href,
      },
    })
    worker.once("error", resolve)
    worker.once("exit", resolve)
  })
}

// The schema and the first document commit can both stall the answering thread, even in WAL mode.
// Keep the worker's connection open through handoff so the last close also checkpoints off-thread.
const JOURNAL_SOURCE = `
  const { parentPort, workerData: { sqlite, init, indexer, file, deskRoot, identity } } = require("node:worker_threads")
  const opening = deskRoot !== undefined
  const fileId = () => {
    const stat = require("node:fs").statSync(file, { bigint: true, throwIfNoEntry: false })
    return stat && [stat.dev, stat.ino].join(":")
  }
  import(opening ? init : sqlite).then(({ openDb, default: Database }) => {
    if (!opening && fileId() !== identity) return
    const db = opening
      ? openDb(deskRoot, { dbPath: file, failFast: true })
      : new Database(require("node:url").pathToFileURL(file).href + "?mode=rw")
    try {
      if (!opening) {
        if (fileId() !== identity) return db.close()
        db.prepare("PRAGMA schema_version").get()
      }
      // Keep the port referenced until the last batch finishes, even across a read with no active handles.
      parentPort.on("message", async (build) => {
        try {
          if (build) {
            const { rebuildIndex } = await import(indexer)
            // A restore asks only whether a task.md was listed. Bound each clone on the answering thread.
            const onActive = listed => {
              let cards = []
              for (const path of listed) {
                if (!path.endsWith("/task.md")) continue
                cards.push(path)
                if (cards.length === 128) {
                  parentPort.postMessage(cards)
                  cards = []
                }
              }
              if (cards.length) parentPort.postMessage(cards)
              parentPort.postMessage("active")
            }
            await rebuildIndex(deskRoot, { ...build, db, onActive })
            parentPort.postMessage("complete")
          }
        } finally {
          parentPort.close()
          db.close()
        }
      })
      parentPort.postMessage(opening ? fileId() : null)
    } catch (error) {
      db.close()
      throw error
    }
  })
`

async function withIndexJournal(file, operation, { deskRoot, identity, warm, onActive }) {
  let workerExited
  let failure
  const journal = await new Promise((resolve, reject) => {
    const worker = new Worker(JOURNAL_SOURCE, {
      eval: true,
      workerData: {
        file, deskRoot, identity,
        init: new URL("../db/init.js", import.meta.url).href,
        indexer: new URL("../indexer/index.js", import.meta.url).href,
        sqlite: new URL("../db/sqlite.js", import.meta.url).href,
      },
    })
    workerExited = new Promise(done => worker.once("exit", done))
    worker.once("error", error => { failure = error; reject(error) })
    worker.once("exit", reject)
    worker.once("message", id => resolve({ worker, id }))
  }).catch(() => null)
  // The ordinary open still owns busy, read-only and damaged-index recovery. A failed handoff must never skip close.
  let build
  let complete = false
  try {
    const opened = operation()
    if (warm && opened && opened === journal?.id) {
      const listed = new Set()
      journal.worker.on("message", message => {
        if (message === "active") onActive(listed)
        else if (message === "complete") complete = true
        else for (const path of message) listed.add(path)
      })
      build = warm
    }
  } finally {
    journal?.worker.postMessage(build)
    await workerExited
  }
  if (build && failure) throw failure
  if (build && !complete) throw Object.assign(new Error("Run the search again. The index worker stopped before indexing finished."), { code: "index_worker_stopped" })
  return Boolean(build)
}

// Reciprocal rank fusion (Cormack et al., 2009) with its usual constant.
const FUSION_K = 60

/** Merges ranked result lists by path: each list adds 1 / (FUSION_K + rank) to a document's score. */
function fuseRankings(lists, limit, coverageFirst) {
  const fused = new Map()
  for (const list of lists) {
    list.forEach((result, rank) => {
      const entry = fused.get(result.path)
      const add = 1 / (FUSION_K + rank + 1)
      if (entry === undefined) fused.set(result.path, { ...result, score: add })
      else {
        // Cite the section that earned the coverage rank, even when another section matched the vector better.
        const evidence = coverageFirst && result.match === "exact_words" ? result : entry
        fused.set(result.path, { ...evidence, matched_terms: entry.matched_terms ?? result.matched_terms, score: entry.score + add, match: "meaning_and_exact_words" })
      }
    })
  }
  return [...fused.values()].map((result) => ({ ...result, score: Number(result.score.toFixed(6)) }))
    .sort((a, b) => (coverageFirst && (b.matched_terms ?? 0) - (a.matched_terms ?? 0)) || b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit)
}

const words = (text) => String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 3)

/** The candidates whose path holds any of the topic's words, most words first: a task's folder and file names say what it is. */
function rankByPath(topic, candidates) {
  const wanted = new Set(words(topic))
  const counts = new Map()
  for (const result of candidates) counts.set(result.path, { result, count: new Set(words(result.path).filter((word) => wanted.has(word))).size })
  return [...counts.values()].filter(({ count }) => count > 0).sort((a, b) => b.count - a.count).map(({ result }) => result)
}

const IGNORED = new Set([".git", ".state", "node_modules"])
const DEFAULT_LIMIT = 10
// A model download that failed is tried again at the next desk change after this long.
const MODEL_RETRY_MS = 60_000
// How long a search waits for the model to load. Loading a downloaded model takes well under a second, so a new
// session's first search on a desk whose vectors are already stored answers by meaning.
const MODEL_WAIT_MS = 3000
// Drop the embedding model's word list and recent vectors when a session stops searching, so active non-searching sessions stay small.
const MODEL_IDLE_MS = 60_000

export const SEARCH_WORDING = Object.freeze({
  ready: "Search is ready.",
  preparing: (pending, total) => `Search is preparing ${pending} of ${total} sections for meaning-based search; exact-word search is ready.`,
  gettingReady: "Meaning-based search is getting ready; exact-word search is ready.",
  modelFailed: (reason) => `Meaning-based search could not load its model (${reason}); exact-word search is ready, and Desk tries again shortly.`,
  recallPreparing: (pending, total) => `${pending} of ${total} desk sections are still being prepared for meaning-based search, so exact-word matches are included.`,
  recallGettingReady: "Meaning-based search is getting ready, so these results match exact words.",
  recallBehind: "Desk is still catching up with this desk's files, so these results match exact words in what it had already read, and recent changes may be missing. Send it again for results by meaning.",
  recallTooSlow: "This computer is too busy to search by meaning in time, so these results match exact words. Send it again for results by meaning.",
  recallFromFiles: "The search index is unavailable, so these results match exact words in the desk's files.",
  oldIndexRemoved: (bytes) => `Desk removed its old search index (${bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`}), which this version no longer uses.`,
})

export function createSearchEngine(options) {
  if (options.filesOnly || needsMember(options.deskRoot)) return scopedSearch(options)
  const { deskRoot, stateDir, semantic, loadModel, watch, batchSize, pauseMs, now, cleanup, modelWaitMs, modelIdleMs, answerWithinMs } = {
    stateDir: path.join(options.deskRoot, ".state"),
    semantic: "background",
    loadModel: loadEmbedder,
    watch: watchNative,
    batchSize: 64,
    pauseMs: 25,
    now: Date.now,
    cleanup: removeOldIndex,
    modelWaitMs: MODEL_WAIT_MS,
    modelIdleMs: MODEL_IDLE_MS,
    answerWithinMs: ANSWER_WITHIN_MS,
    ...options,
  }
  // Keeping `.state/` out of Git and installing the card guard run git several times, which takes hundreds of milliseconds
  // on Windows, so a worker does them off the server's event loop.
  // Linked sessions keep the cache outside Git and must not edit the primary checkout's shared hooks or excludes.
  const tidying = options.linkedWorktree ? null : tidyRepository(deskRoot)
  const indexFile = indexDbPath(stateDir)
  const indexedBefore = existsSync(indexFile)
  let db = null
  let openedFile = null
  let inMemory = false
  const store = semantic === "unsupported" ? null : openVectorStore(stateDir, MODEL.id)
  let oldIndex = { removed: false, bytes: 0 }
  // Neither rejects: every failure leaves the files for the next start.
  const cleaning = Promise.all([
    Promise.resolve(cleanup(stateDir)).then((result) => { oldIndex = result }),
    // A worktree's search files live in `<deskStateDir>/search/<root key>`.
    options.linkedWorktree ? removeGoneWorktreeSearch(path.resolve(stateDir, "../..")) : null,
  ])
  let built = false
  let dirty = true
  let refreshing = null
  // During the first read of the desk: resolves once every document outside the archive can be searched.
  let activeIndexed = null
  let activeRefresh = null
  let revision = 0
  const searches = new Set()
  let embedding = null
  let model = null
  let modelError = null
  let modelFailedAt = 0
  let modelLoading = null
  const modelAbort = new AbortController()
  let closed = false
  let closing = null
  let indexFailure = null
  let directFiles = false
  let recoveryGeneration = 0
  let modelTimer = null
  // Without a watcher every search reads the desk again first.
  let watcherFailed = false
  const watcher = startWatcher()
  // After the first full read, a refresh rereads only the Markdown files the watcher or a Desk write named. A change it
  // cannot place (a folder created, moved or removed, a .gitignore, an event without a name) reads the whole desk again.
  let fullScan = true
  let rereadAll = false
  let changedFiles = new Set()
  let otherPaths = new Set()

  function ensureDb() {
    if (db !== null) return db
    const open = () => {
      db = openDb(deskRoot, { dbPath: inMemory ? ":memory:" : indexFile, failFast: true })
      openedFile = inMemory ? null : fileId()
    }
    try {
      open()
    } catch (error) {
      if (/^SQLITE_(?:NOTADB|CORRUPT)$/u.test(error.code)) discardIndex()
      else if (!useMemory(error)) throw error
      open()
    }
    return db
  }

  // In a state folder it cannot write to, this session keeps its own index in memory. True when that is new.
  function useMemory(error) {
    if (inMemory || !/^(?:SQLITE_(?:CANTOPEN|READONLY)|EACCES|EPERM|EROFS)$/u.test(error.code)) return false
    closeDb(db)
    db = null
    built = false
    return inMemory = true
  }

  const fileId = () => {
    const stat = statSync(indexFile, { bigint: true, throwIfNoEntry: false })
    return stat && [stat.dev, stat.ino].join(":")
  }

  // A damaged index holds nothing the desk's files do not: the next read builds it again. A file another session has already put in its place stays.
  function discardIndex() {
    const replaced = db !== null && openedFile !== fileId()
    closeDb(db)
    db = null
    if (replaced) return
    try {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(indexFile + suffix, { force: true })
    } catch {
      // Windows keeps a file another session has open: the damage is met again, and searches read the files until it closes.
    }
  }

  function clearModelTimer() {
    if (modelTimer !== null) { clearTimeout(modelTimer); modelTimer = null }
  }

  function scheduleModelUnload() {
    clearModelTimer()
    if (closed || model === null || modelIdleMs <= 0) return
    modelTimer = setTimeout(() => {
      modelTimer = null
      model = null
    }, modelIdleMs)
    modelTimer.unref?.()
  }

  function startWatcher() {
    try {
      // On Windows a root spelled with an 8.3 short name makes a recursive watch abort the process, so the long name is watched.
      /* istanbul ignore next -- the platform split */
      const root = process.platform === "win32" ? realpathSync.native(deskRoot) : deskRoot
      const handle = watch(root, { recursive: true, persistent: false }, (_event, filename) => {
        noteChange(filename == null ? null : String(filename))
      })
      handle.on?.("error", () => { watcherFailed = true })
      return handle
    } catch {
      watcherFailed = true
      return null
    }
  }
  // `changed` is a desk-relative path with either separator. A change that cannot be placed (null, or a path that leaves the desk) reads the whole desk again.
  function noteChange(changed, { folder = false } = {}) {
    const rel = typeof changed === "string" && !path.win32.isAbsolute(changed) && !path.posix.isAbsolute(changed) ? changed.replaceAll("\\", "/") : null
    if (rel === null || rel.split("/").includes("..")) {
      fullScan = true
    } else if (IGNORED.has(rel.split("/")[0])) {
      return
    } else if (folder) {
      fullScan = true
    } else if (rel.endsWith(".md")) {
      changedFiles.add(rel)
    } else {
      otherPaths.add(rel)
    }
    revision++
    dirty = true
  }

  // A vanished folder can look like a file, even one ending in .md. Check the first indexed path at or after its prefix.
  async function movesFiles(paths, files, listed) {
    let next
    const hadChildren = (rel) => {
      next ??= db.prepare("SELECT path FROM docs WHERE path >= ? ORDER BY path LIMIT 1").pluck()
      return next.get(`${rel}/`)?.startsWith(`${rel}/`)
    }
    let newCard
    for (const rel of files) {
      if (listed && isArchived(rel)) continue
      if (hadChildren(rel)) return true
      if (files.size + paths.size > 1 && rel.endsWith("/task.md") && !hadChildren(path.posix.dirname(rel))) newCard = rel
    }
    // Before the first index write a watcher can name just a vanished folder and the new card. A second
    // named file that still exists is an ordinary save. Leave archived paths for the full refresh to inspect.
    const candidates = newCard ? [...paths, ...files] : paths
    for (const rel of candidates) {
      if (rel === newCard) continue
      if (listed && isArchived(rel)) {
        // A watcher names files and folders alike. The first listing can identify a restored task
        // folder without opening the archive or widening a save because an archived file changed.
        if (listed.has(`${rel}/task.md`)) return true
        continue
      }
      if (rel.split("/").at(-1) === ".gitignore") return true
      const found = await stat(path.join(deskRoot, rel)).catch(() => null)
      if (found === null) {
        if (newCard || !rel.split("/").at(-1).includes(".") || hadChildren(rel)) return true
      } else if (found.isDirectory()) return true
    }
    return false
  }

  function refresh(background = false) {
    if (refreshing !== null) return refreshing
    refreshing = (async () => {
      ++recoveryGeneration
      directFiles = false
      dirty = false
      const files = changedFiles
      const others = otherPaths
      const full = fullScan || watcherFailed || !built
      changedFiles = new Set()
      otherPaths = new Set()
      fullScan = false
      let onActive
      activeIndexed = built || indexFailure !== null ? null : new Promise((resolve) => { onActive = resolve })
      try {
        // The index file must not appear before Git ignores `.state/`. Awaiting also lets `refreshing` hold this run before an index that fails to open at once can end it: nothing would clear it again.
        await tidying
        const scanAll = full || await movesFiles(others, files)
        const restoring = indexFailure !== null
        const generation = recoveryGeneration
        // A busy index or a full disk leaves what is stored sound; after any other failure every file is read again.
        const reread = rereadAll || (restoring && !/^SQLITE_(?:BUSY|LOCKED|FULL)/u.test(indexFailure))
        const scan = { tombstones: { pluginRoot: deskPluginRoot() }, reread, strict: restoring, ...(scanAll || reread ? {} : { changed: files }) }
        const warmed = db === null && !inMemory && !existsSync(indexFile) && await withIndexJournal(indexFile, () => {
          ensureDb()
          return openedFile
        }, { deskRoot, warm: background && onActive && scan, onActive })
        if (!warmed) await rebuildIndex(deskRoot, { ...scan, db: ensureDb(), onActive })
        rereadAll = false
        built = true
        if (generation === recoveryGeneration) {
          indexFailure = null
          directFiles = false
        } else {
          dirty = true
          fullScan = true
        }
      } catch (error) {
        dirty = true
        fullScan = true
        if (!/^SQLITE_/u.test(error.code) || !useMemory(error)) {
          noteFailure(error)
          throw error
        }
      } finally {
        activeIndexed = null
        refreshing = null
      }
      if (!built) return refresh()
      // A failure arriving during a tolerant refresh requires a strict read before any caller can use that index.
      if (dirty && indexFailure !== null) return refresh()
      embedInBackground()
    })()
    activeRefresh?.controller.abort({ replacement: refreshing })
    activeRefresh = null
    return refreshing
  }

  // Whether searches can go on from the files; the index is then read again in full.
  function noteFailure(error) {
    if (!recoverableIndexFailure(error)) return false
    recoveryGeneration += 1
    indexFailure = error.code
    directFiles = false
    dirty = true
    fullScan = true
    if (/^SQLITE_(?:NOTADB|CORRUPT)/u.test(error.code)) discardIndex()
    return true
  }

  // Share a pass until another change. The indexer checks the signal before each transaction, so a slower
  // pass cannot remove a restored file or put an excluded one back after a newer pass.
  function refreshActive(listed) {
    if (activeRefresh?.revision === revision && !watcherFailed) return activeRefresh.pending
    const controller = new AbortController()
    const { signal } = controller
    const pending = (async () => {
      const files = new Set(changedFiles)
      const scan = fullScan || watcherFailed || await movesFiles(new Set(otherPaths), files, listed)
      signal.throwIfAborted()
      // A full refresh must still see a move even after this pass removes the old folder's last indexed child.
      if (scan) fullScan = true
      await rebuildIndex(deskRoot, {
        db, tombstones: { pluginRoot: deskPluginRoot() }, activeOnly: true, signal, ...(scan ? {} : { changed: [...files].filter((rel) => !isArchived(rel)) }),
      })
    })().catch((error) => {
      // The replacement may already have failed and left the queue. Its callers must see that failure too.
      if (signal.aborted) return signal.reason.replacement
      activeRefresh = null
      throw error
    })
    activeRefresh?.controller.abort({ replacement: pending })
    activeRefresh = { revision, controller, pending }
    return pending
  }

  // `active`: the caller searches outside the archive only.
  async function current(active = false) {
    if (!built || dirty || watcherFailed || db === null || refreshing !== null) {
      const joined = refreshing !== null
      const refreshed = refresh()
      const listed = await (active && activeIndexed !== null ? Promise.race([refreshed, activeIndexed]) : refreshed)
      if (!joined) return
      if (refreshing === refreshed) {
        if (dirty || watcherFailed) await refreshActive(listed)
        return
      }
      // A refresh that was already running may have listed the desk's files before a save this search follows.
      // Of the searches that waited together, the first starts the next refresh and the others join it.
      if (dirty || refreshing !== null) await refresh()
    }
  }

  function ensureModel() {
    if (closed || store === null || model !== null || modelLoading !== null) return modelLoading
    if (modelError !== null && now() - modelFailedAt < MODEL_RETRY_MS) return null
    modelLoading = loadModel({ stateDir, signal: modelAbort.signal }).then((loaded) => {
      if (closed) return
      model = loaded
      modelError = null
    }, (error) => {
      if (closed) return
      modelError = error.message
      modelFailedAt = now()
    }).finally(() => { modelLoading = null })
    return modelLoading
  }

  // Starts loading the model, if it is not loaded, and resolves once it is or after `ms`, whichever comes first.
  async function modelWithin(ms) {
    const loading = ensureModel()
    if (loading === null) return
    let timer
    await Promise.race([loading, new Promise((resolve) => { timer = setTimeout(resolve, ms) })])
    clearTimeout(timer)
  }

  // The distinct section texts, by hash, with no vector yet. Their texts are read a batch at a time. Every recall asks several times, so the answer is kept until either file changes.
  let knownPending = null
  function pendingHashes() {
    const vectors = store.version
    const version = `${db.version()} ${vectors}`
    if (vectors === null || knownPending?.db !== db || knownPending.version !== version) {
      // Read before the vectors are, so damage in the index is not taken for damage in the vectors file.
      const hashes = db.prepare("SELECT DISTINCT text_hash FROM chunks WHERE text_hash IS NOT NULL ORDER BY text_hash").pluck().all()
      knownPending = { db, version, hashes: store.missing(hashes) }
    }
    return knownPending.hashes
  }

  function sectionCounts() {
    const total = db.prepare("SELECT COUNT(DISTINCT text_hash) FROM chunks").pluck().get()
    const pending = store === null ? total : pendingHashes().length
    return { total, ready: total - pending, pending }
  }

  // The model reads its vectors from a file. When that fails, the next use loads the model again, which downloads a damaged or missing file.
  function embedText(text) {
    try {
      return model.embed(text)
    } catch (error) {
      model = null
      throw error
    }
  }

  function embedInBackground() {
    if (store === null || closed || db === null || pendingHashes().length === 0) return null
    clearModelTimer()
    embedding ??= (async () => {
      await null
      try {
        await ensureModel()
        if (model === null || closed) return
        // A short pause between batches keeps the machine responsive while a whole desk is embedded the first time.
        // Texts that changed during a pass are found by the next pass.
        const textOf = db.prepare("SELECT text FROM chunks WHERE text_hash = ? LIMIT 1").pluck()
        // One still missing after its pass, in the same file, cannot be stored, so the passes end.
        for (let pending = pendingHashes(), first = null, file; pending.length > 0 && !(file === store.replacements && pending.includes(first)) && !closed; pending = pendingHashes()) {
          first = pending[0]
          file = store.replacements
          for (let start = 0; start < pending.length && !closed; start += batchSize) {
            // A section edited away since the pass began has no text left to embed.
            const batch = pending.slice(start, start + batchSize).map((hash) => [hash, textOf.get(hash)]).filter(([, text]) => text !== undefined)
            store.save(batch.map(([hash, text]) => [hash, embedText(text)]))
            await new Promise((resolve) => setTimeout(resolve, pauseMs))
          }
        }
      } catch {
        // A vector that could not be read or saved is embedded again at the next desk change.
      } finally {
        embedding = null
        scheduleModelUnload()
      }
    })()
    return embedding
  }

  async function lexical(request) {
    try {
      const timeline = request.kind === "timeline"
      await current(!timeline && !["archived", "all"].includes(request.scope))
      const backend = timeline ? indexedTimeline : indexedSearch
      return await backend({ deskRoot, db, input: request, opts: { now: request.now } })
    } catch (error) {
      if (![undefined, "lexical", "timeline"].includes(request.kind)) throw error
      return fromFiles(request, error)
    }
  }

  // Answers an exact-word request from the desk's files after the index failed with `error`.
  async function fromFiles(request, error) {
    if (!noteFailure(error)) throw error
    const generation = recoveryGeneration
    const result = await directLexicalSearch({ ...request, deskRoot }, { strict: true })
    if (generation === recoveryGeneration) directFiles = true
    return result
  }

  // The best-scoring section per document, best documents first.
  function rankByMeaning(vector, scope, limit, effectiveNow) {
    const docs = db.prepare("SELECT id, path AS doc_path, kind, track, task_slug, status, updated_at, snapshot_date, is_archived FROM docs").all()
      .filter((row) => passesScope(row, scope, "all"))
    const owners = loadTaskContext(db, docs)
    const eligible = new Map(docs.map((row) => [row.id, row]))
    const scoreOf = store.scores(vector)
    const best = new Map()
    for (const { id, doc_id, text_hash } of db.prepare("SELECT id, doc_id, text_hash FROM chunks").iterate()) {
      const row = eligible.get(doc_id)
      const score = row && scoreOf(text_hash)
      if (score === undefined) continue
      const enriched = row.enriched ??= enrichSearchRow({ row, owners, now: effectiveNow })
      const weighted = score * enriched.multiplier
      if (!(best.get(doc_id)?.score >= weighted)) {
        best.set(doc_id, {
          path: row.doc_path, kind: row.kind, track: row.track, task_slug: row.task_slug, status: enriched.status,
          updated_at: row.updated_at, ...enriched.extra, chunk: id, score: Number(weighted.toFixed(4)), match: "meaning",
        })
      }
    }
    const textOf = db.prepare("SELECT text FROM chunks WHERE id = ?").pluck()
    return [...best.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit)
      .map(({ chunk, ...result }) => ({ ...result, snippet: makeSnippet(textOf.get(chunk), []) }))
  }

  async function exactWords(text, scope, limit, effectiveNow, coverageFirst) {
    return asExactWords(await indexedSearch({ deskRoot, db, input: { query: text, scope: scope ?? "all", limit, coverageFirst }, opts: { now: effectiveNow } }))
  }
  const asExactWords = ({ results }) => results.map(({ score_breakdown, ...result }) => ({ ...result, match: "exact_words" }))

  async function recall(request) {
    const topic = String(request.topic ?? "").trim()
    if (!topic) return { topic, results: [], note: "empty topic" }
    const limit = Number.isInteger(request.limit) && request.limit > 0 ? Math.min(request.limit, MAX_LIMIT) : DEFAULT_LIMIT
    const effectiveNow = request.opts?.now ?? now()
    try {
      return await recallFromIndex(topic, request.scope, limit, effectiveNow, request.coverageFirst, Math.min(answerWithinMs, request.answerWithinMs ?? answerWithinMs))
    } catch (error) {
      const found = await fromFiles({ query: topic, scope: request.scope ?? "all", limit, now: effectiveNow, coverageFirst: request.coverageFirst }, error)
      return { topic, results: asExactWords(found), search_mode: "exact_words", note: SEARCH_WORDING.recallFromFiles }
    }
  }

  // Whether an earlier read of the desk, by this session or a previous one, can be searched while a new one runs.
  function hasEarlierRead() {
    if (indexFailure !== null || closed || !(built || indexedBefore)) return false
    return ensureDb().prepare("SELECT 1 FROM docs LIMIT 1").get() !== undefined
  }

  async function recallFromIndex(topic, scope, limit, effectiveNow, coverageFirst, withinMs) {
    const started = performance.now()
    const byWords = async (note) => ({ topic, results: await exactWords(topic, scope, limit, effectiveNow, coverageFirst), search_mode: "exact_words", note })
    const catchingUp = (async () => {
      const loading = modelWithin(modelWaitMs)
      if (!built) await current()
      await loading
      await current()
      return true
    })()
    let timer
    const inTime = await Promise.race([catchingUp, new Promise((resolve) => { timer = setTimeout(resolve, withinMs, false) })])
    clearTimeout(timer)
    if (!inTime) {
      if (hasEarlierRead()) {
        // It goes on, for the next search. A failure is kept by the refresh itself.
        void Promise.allSettled([catchingUp])
        return byWords(SEARCH_WORDING.recallBehind)
      }
      await catchingUp
    }
    embedInBackground()
    if (model !== null && performance.now() - started > withinMs) return byWords(SEARCH_WORDING.recallTooSlow)
    let meaning = null
    try {
      if (model !== null) meaning = embedText(topic)
    } catch { /* answered by exact words */ }
    if (meaning === null) {
      return byWords(SEARCH_WORDING.recallGettingReady)
    }
    scheduleModelUnload()
    // The rankings, fused by reciprocal rank: a document strong on meaning, on exact words and in its file name rises
    // above one strong on only one of them, and exact words also cover sections that have no vector yet.
    // Fuse the same full public page for every multi-desk limit, after ranking the entire lexical match set.
    const pool = coverageFirst ? MAX_LIMIT : Math.max(limit * 5, MAX_LIMIT)
    const { pending, total } = sectionCounts()
    const rankings = [rankByMeaning(meaning, scope, pool, effectiveNow), await exactWords(topic, scope, pool, effectiveNow, coverageFirst)]
    const results = fuseRankings([...rankings, rankByPath(topic, rankings.flat())], limit, coverageFirst)
    if (pending === 0) return { topic, results, search_mode: "meaning" }
    return { topic, results, search_mode: "meaning_and_exact_words", note: SEARCH_WORDING.recallPreparing(pending, total) }
  }

  function searchStatus() {
    if (indexFailure !== null) {
      return {
        state: "index_unavailable", lexical_backend: directFiles ? "files" : "unavailable", index_error: indexFailure,
        message: directFiles ? "The search index is unavailable; exact-word searches read current files."
          : "The search index is unavailable; file-based recovery has not succeeded.",
      }
    }
    let counts = { total: 0, ready: 0, pending: 0 }
    try {
      if (db !== null && built) counts = sectionCounts()
    } catch (error) {
      if (!noteFailure(error)) throw error
      return searchStatus()
    }
    const removed = oldIndex.removed ? { old_index_removed: SEARCH_WORDING.oldIndexRemoved(oldIndex.bytes) } : {}
    if (store === null) return { state: "exact_words_only", message: "Meaning-based search is off for this desk; exact-word search is ready.", ...removed }
    const readyOnDisk = built && counts.pending === 0
    const state = modelError !== null && model === null ? "model_unavailable"
      : readyOnDisk ? "ready"
        : model === null || !built ? "getting_ready"
          : "preparing"
    const message = state === "model_unavailable" ? SEARCH_WORDING.modelFailed(modelError)
      : state === "getting_ready" ? SEARCH_WORDING.gettingReady
        : state === "preparing" ? SEARCH_WORDING.preparing(counts.pending, counts.total) : SEARCH_WORDING.ready
    return { state, message, sections_total: counts.total, sections_ready: counts.ready, model: MODEL.id, ...removed }
  }

  return {
    // Reads the desk into the index in the background, so the first search does not wait for it. A failed read is tried again at the next search.
    warm() { refresh(true).catch(() => {}) },
    // What a Desk write calls with each desk-relative path it changed, so the next search reads it again.
    noteChange,
    // What the search tools call.
    lexical(request) {
      const search = lexical(request)
      searches.add(search)
      return search.finally(() => searches.delete(search))
    },
    async semantic(request) {
      return recall(request)
    },
    async reindex() {
      rereadAll = true
      noteChange(null)
      await refresh()
      return { status: "ok", action: "reindexed", search: searchStatus() }
    },
    searchStatus,
    // Keep the database open until searches that joined the first read have also consumed their results.
    async settled() {
      await Promise.all([cleaning, tidying])
      while (refreshing || embedding || modelLoading || searches.size) await Promise.allSettled([refreshing, embedding, modelLoading, ...searches])
    },
    async close() {
      if (closing) return closing
      closed = true
      modelAbort.abort()
      clearModelTimer()
      watcher?.close()
      closing = this.settled().then(async () => {
        try {
          if (db !== null) {
            const retiring = db
            db = null
            if (inMemory) closeDb(retiring)
            else await withIndexJournal(indexFile, () => closeDb(retiring), { identity: openedFile })
          }
        } finally {
          model = null
          store?.close()
        }
      }).finally(() => { closing = null })
      return closing
    },
  }
}

import { Worker } from "node:worker_threads"
import { directLexicalSearch } from "./direct-lexical.js"
import { fetchedView } from "./fetched.js"

// How long a search may take before it answers with what it has. Some hosts give up on a call after 60 s and show the agent nothing.
export const ANSWER_WITHIN_MS = 20_000
// A host that gives up after 60 s counts from when it sent the call, so time already spent waiting for Desk to start comes off.
const ANSWER_BY_MS = 50_000
export const answerWithin = (waitedMs = 0) => Math.min(ANSWER_WITHIN_MS, Math.max(1000, ANSWER_BY_MS - waitedMs))

// One disposable corpus at a time, off the MCP thread. Never start another desk's engine: that would install
// hooks, write indexes and trust cached sections outside the selected member's scope.
export async function readFiles(targets, request, onPage) {
  const pages = []
  const send = (page) => { pages.push(page); onPage?.(page) }
  const recall = request.kind === "recall"
  for (const target of targets) {
    try {
      const search = async options => {
        const found = await directLexicalSearch({
          ...request, deskRoot: target.path,
          ...(recall ? { query: request.topic, scope: request.scope ?? "all" } : {}),
        }, { person: target.person, strict: true, shortlist: true, ...options })
        return recall ? {
          topic: request.topic, search_mode: "exact_words",
          results: found.results.map(({ score_breakdown, ...hit }) => ({ ...hit, match: "exact_words" })),
        } : found
      }
      if (target.fetched) {
        try {
          if (request.kind === "file") {
            send({ target, file: await fetchedView(target, request.file) })
          } else {
            const view = await fetchedView(target)
            const result = await search({ snapshot: view.snapshot })
            const changes = await search({ local: view.local })
            send({ target: { ...target, dateWarning: view.dateWarning }, result, changes })
          }
          continue
        } catch {
          target.fetchedFailed = true
        }
      }
      send({ target, result: request.kind === "file" ? null : await search() })
    } catch {
      send({ desk: target.name, reason: "Check that the desk files and .gitignore are readable, then retry." })
    }
  }
  return pages
}

const SOURCE = `
  const { workerData: { url, targets, request }, parentPort } = require("node:worker_threads")
  import(url).then(mod => {
    const send = (page, index) => parentPort.postMessage({ page, index })
    if (request.kind === "task") {
      return Promise.all(targets.map((target, index) => mod.readFiles([target], request, page => send(page, index))))
    }
    let index = 0
    return mod.readFiles(targets, request, page => send(page, index++))
  })
`

/** One page per target. With `withinMs`, a desk not read by then gets a page with `late` and a reason instead of results. */
export function searchFiles(targets, request, signal, { withinMs } = {}) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    // Folder lookups can finish out of order. Keep slots by registry position, not by possibly repeated name.
    const pages = []
    let received = 0
    const worker = new Worker(SOURCE, { eval: true, workerData: { url: import.meta.url, targets, request } })
    const abort = () => worker.terminate()
    signal?.addEventListener("abort", abort, { once: true })
    const timer = withinMs === undefined ? undefined : setTimeout(() => {
      resolve(targets.map(({ name }, index) => pages[index] ?? {
        desk: name, late: true, reason: `Reading this desk took longer than ${withinMs / 1000} s. To wait for it, search it alone: desks: [${JSON.stringify(name)}].`,
      }))
      worker.terminate()
    }, withinMs)
    worker.on("message", ({ page, index }) => {
      pages[index] = page
      if (++received === targets.length) resolve(pages)
    })
    worker.once("error", reject)
    worker.once("exit", () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      reject(signal?.reason)
    })
  })
}

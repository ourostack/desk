import { Worker } from "node:worker_threads"
import { directLexicalSearch } from "./direct-lexical.js"

// One disposable corpus at a time, off the MCP thread. Never start another desk's engine: that would install
// hooks, write indexes and trust cached sections outside the selected member's scope.
export async function readFiles(targets, request) {
  const pages = []
  const recall = request.kind === "recall"
  for (const target of targets) {
    try {
      const found = await directLexicalSearch({
        ...request, deskRoot: target.path,
        ...(recall ? { query: request.topic, scope: request.scope ?? "all" } : {}),
      }, { person: target.person, strict: true, shortlist: true })
      const result = recall ? {
        topic: request.topic, search_mode: "exact_words",
        results: found.results.map(({ score_breakdown, ...hit }) => ({ ...hit, match: "exact_words" })),
      } : found
      pages.push({ target, result })
    } catch {
      pages.push({ desk: target.name, reason: "Check that the desk files and .gitignore are readable, then retry." })
    }
  }
  return pages
}

const SOURCE = `
  const { workerData: { url, targets, request }, parentPort } = require("node:worker_threads")
  import(url).then(mod => mod.readFiles(targets, request)).then(pages => parentPort.postMessage(pages))
`

export function searchFiles(targets, request, signal) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const worker = new Worker(SOURCE, { eval: true, workerData: { url: import.meta.url, targets, request } })
    const abort = () => worker.terminate()
    signal?.addEventListener("abort", abort, { once: true })
    worker.once("message", resolve)
    worker.once("error", reject)
    worker.once("exit", () => {
      signal?.removeEventListener("abort", abort)
      reject(signal?.reason)
    })
  })
}

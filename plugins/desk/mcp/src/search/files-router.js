// Searches made before the session's search engine has started read the files directly.
import { directLexicalSearch } from "./direct-lexical.js"

const STARTING = "Desk search is still starting; try again in a few seconds."
const FROM_FILES = "Search matches exact words in the allowed files."

// A shared cache cannot establish which member may read a section. Scoped reads always start from the files.
export const scopedSearch = Object.freeze({
  filesOnly: true,
  warm() {},
  noteChange() {},
  close() {},
  searchStatus: () => ({ state: "exact_words_only", message: FROM_FILES }),
  async reindex() {
    return { status: "ok", action: "not_needed", search: this.searchStatus() }
  },
})

const filesRouter = Object.freeze({
  async lexical(request) {
    return directLexicalSearch(request)
  },
  async semantic(request) {
    const result = await directLexicalSearch({ ...request, now: request.opts?.now ?? request.now, query: request.topic, scope: request.scope ?? "all" })
    return { topic: request.topic, results: result.results, search_mode: "exact_words", note: "Meaning-based search is getting ready, so these results match exact words." }
  },
  async reindex() {
    return { status: "error", code: "search_starting", message: STARTING }
  },
})

/** The engine owns classified index recovery; before admission, searches read files directly. */
export function searchRouter(engine) {
  return engine?.filesOnly || typeof engine?.lexical === "function" ? engine : filesRouter
}

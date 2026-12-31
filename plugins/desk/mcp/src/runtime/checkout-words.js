// What a sync says about two things an agent can't see from the block alone (#3908).
import { shellQuote } from "../util/shell-quote.js"

const KEPT_MS = 24 * 60 * 60_000

/** The settled old copies of the last day, with new ones added. A push that is tried again settles the same copy again. */
export function recentOldCopies(recorded, added = [], now = Date.now()) {
  const at = new Date(now).toISOString()
  const kept = (Array.isArray(recorded) ? recorded : []).filter(item => now - Date.parse(item.at) < KEPT_MS)
  const known = new Set(kept.map(({ commit, path }) => `${commit}:${path}`))
  return [...kept, ...added.filter(({ commit, path }) => !known.has(`${commit}:${path}`)).map(item => ({ ...item, at }))]
}

/** One sentence naming each file where a save held an old copy, or an empty string. */
export function oldCopyWords(copies) {
  if (copies.length === 0) return ""
  const named = copies.map(({ path, commit }) => `${path} (the save's own copy: git show ${shellQuote(`${commit.slice(0, 12)}:${path}`)})`).join(", ")
  return `A save held an older version of a file than the remote, so Desk keeps the remote's newer one: ${named}.`
}

/** The uncommitted files that kept the checkout from updating, or an empty string. */
export function heldBackFiles(checkout) {
  return checkout?.state === "behind" && checkout.reason === "local_changes" && checkout.paths?.length ? checkout.paths.join(", ") : ""
}

/** While a sync is blocked: the uncommitted files that would still hold the checkout back afterwards, or an empty string. */
export function alsoHeldBackWords(checkout) {
  const files = heldBackFiles(checkout)
  return files && `Settling that won't be enough to update this checkout: uncommitted changes to ${files} are also in the way. Review them with git status --ignored, and keep what another session wrote.`
}

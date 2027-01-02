// The review evidence that gives a card a pull request, independently of the branch `work` already reserves for it.
import { readWait } from "./waits.js"

export const soleReview = (names, refs) => new Set(names.filter((ref) => refs.get(ref)?.__typename === "PullRequest").map((ref) => ref.toLowerCase())).size === 1

export const reviewsOf = ({ rows, repos }) => (rows ?? []).filter(({ state }) => state === "in review").map(({ evidence, repo }) => readWait(evidence, repo ?? repos[0]?.name))

/** A review can name several pull requests. One it also waits for is a prerequisite unless it's the review's only pull request. */
export function reviewPulls(reviews, refs) {
  const known = new Map([...refs].map(([ref, node]) => [ref.toLowerCase(), node]))
  return new Set(reviews.flatMap(({ names, waits }) => {
    const named = names.map((ref) => ref.toLowerCase())
    const awaited = new Set((waits ?? []).map(({ ref }) => ref?.toLowerCase()))
    return named.filter((ref) => !awaited.has(ref) || soleReview(named, known))
  }))
}

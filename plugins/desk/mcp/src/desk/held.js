// Which issues and pull requests a card has, read the same way by `work`, which opens no agent of their own for those issues, and by the card
// tools, which say so when a card takes one.

import { createHash } from "node:crypto"
import { SETTLED } from "./steps.js"
import { readWait } from "./waits.js"

/** The statuses in which a card gets an agent. */
export const WORKED = ["processing", "validating"]

/** The branch `work` gives an issue or card. */
export const cardName = (id) => `card-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`

export const refOf = (node) => `${node.repository.nameWithOwner}#${node.number}`

export const soleReview = (names, refs) => new Set(names.filter((ref) => refs.get(ref)?.__typename === "PullRequest").map((ref) => ref.toLowerCase())).size === 1

/** What one step has: what it names, not what it only waits for, nor an issue whose pull request it waits for while that isn't the card's own. */
export const heldByStep = ({ names, waits, state }, { refs, now, branch }) => {
  const has = (ref) => names.some((name) => name.toLowerCase() === ref.toLowerCase())
  const own = []
  const awaited = (waits ?? []).filter(({ ref }) => ref).flatMap(({ ref, by }) => {
    const pull = refs.get(ref)
    // A stopped review is the step's work even when the step also waits for it.
    if (pull?.__typename === "PullRequest" && (pull.headRefName === branch || (state === "in review" && has(ref) && soleReview(names, refs)))) own.push(ref)
    return [ref, ...(pull?.state === "OPEN" && pull.headRefName !== branch && !has(ref) && !(by <= now) ? (pull.closingIssuesReferences?.nodes ?? []).map(refOf) : [])]
  }).map((ref) => ref.toLowerCase())
  return [...new Set([...own, ...names.filter((name) => !awaited.includes(name.toLowerCase()))])]
}

/** A card's unfinished steps, each with the `waits` and `names` of its evidence. Without any, its next step is its one step. */
export const unfinished = ({ rows, next, repos }) => {
  const left = (rows ?? []).filter((row) => !SETTLED.includes(row.state))
  return (left.length > 0 ? left : [{ evidence: next, repo: null }]).map((row) => ({ id: row.id, after: row.depends_on ?? [], state: row.state, ...readWait(row.evidence, row.repo ?? repos[0]?.name) }))
}

/** The issues and pull requests the card's unfinished steps have, whatever the card's status. */
export const namedBy = (card, known) => unfinished(card).flatMap((row) => heldByStep(row, known))

/** The issues that get no agent of their own because of this card. It has none unless it gets an agent itself, nor one that any of its steps waits for, unless that step comes after the one that names it: then the named work is the card's own. Pull requests it names may be among them. */
export const issuesHeldBy = (card, known) => {
  if (!WORKED.includes(card.status)) return []
  const rows = unfinished(card)
  const earlier = (row, seen = new Set()) => {
    for (const id of row.after) if (!seen.has(id)) earlier(rows.find((one) => one.id === id) ?? { after: [] }, seen.add(id))
    return seen
  }
  return rows.flatMap((row) => {
    const awaited = new Set(rows.filter((one) => !earlier(one).has(row.id)).flatMap(({ waits }) => waits ?? []).flatMap(({ ref }) => ref?.toLowerCase() ?? []))
    return heldByStep(row, known).filter((ref) => !awaited.has(ref.toLowerCase()))
  })
}

import { createHash } from "node:crypto"

const fingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const id = value => Number.isSafeInteger(value) && value > 0
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
const time = value => typeof value === "string" && Number.isFinite(Date.parse(value))
const body = value => value === null || typeof value === "string"
const unique = (items, valid) => Array.isArray(items) && items.every(valid) && new Set(items).size === items.length
const check = condition => {
  if (!condition) throw Object.assign(new Error("Wait for the next poll: GitHub’s issue and history reads are incomplete or disagree."), { code: "drains_pickup_snapshot_incomplete" })
}

export function validSnapshot(value) {
  return id(value?.issueId) && hash(value.proof) && unique(value.events, id) && unique(value.references, hash) &&
    Number.isSafeInteger(value.reopens) && value.reopens >= 0 && value.reopens <= value.events.length &&
    value.comments && typeof value.comments === "object" && !Array.isArray(value.comments) &&
    Object.entries(value.comments).every(([key, digest]) => /^[1-9]\d*$/u.test(key) && hash(digest)) &&
    unique(value.edits, hash) && value.edits.length <= 100
}

const issueKey = issue => [issue.id, issue.node_id, issue.number, issue.state, issue.updated_at, issue.title, issue.body ?? "", issue.comments,
  issue.labels.map(label => label.name ?? label).sort(), issue.assignees.map(user => user.login).sort()]
const commentKey = comment => fingerprint([comment.id, comment.updated_at, comment.user.login.toLowerCase(), comment.body])
const referenceKey = event => fingerprint([event.node_id ?? event.id, event.source?.issue?.id, event.created_at])
const tracked = new Set(["closed", "reopened", "assigned", "unassigned", "labeled", "unlabeled"])

// GitHub exposes a rolling window of the last 100 edits. Missing IDs below the cap, or a window without overlap, cannot prove continuity.
function editWindow(page, previous, listed) {
  check(page && page.hasMore === false && Array.isArray(page.edits) && page.edits.length === page.total && page.total <= 100 &&
    body(page.body) && body(listed.body) &&
    page.nodeId === listed.node_id && page.state === listed.state && page.title === listed.title && (page.body ?? "") === (listed.body ?? "") &&
    Date.parse(page.updatedAt) === Date.parse(listed.updated_at))
  const ids = page.edits.map(edit => {
    check(typeof edit?.id === "string" && edit.id && time(edit.editedAt) && Date.parse(edit.editedAt) <= Date.parse(listed.updated_at) &&
      !edit.deletedAt && edit.editor?.login)
    return fingerprint(edit.id)
  })
  const known = new Set(previous)
  const overlap = ids.filter(key => known.has(key)).length
  check(unique(ids, hash) && (overlap === known.size || (ids.length === 100 && overlap > 0)))
  const added = page.edits.filter((_, i) => !known.has(ids[i]))
  return { edits: ids.sort(), added }
}

/** Read one complete version. Use REST issue-event IDs throughout; the named drain's batched timeline drops those IDs. */
async function read(api, repo, listed, prior, affordable) {
  const { number } = listed
  const route = `/repos/${repo}/issues/${number}`
  const permit = () => {
    if (!affordable()) throw Object.assign(new Error("Wait for GitHub’s quota to reset before checking the issue again."), { code: "drains_rate_limited" })
  }
  permit()
  const page = await api.editPage(repo, number, { snapshot: true })
  const { edits, added } = editWindow(page, prior?.edits, listed)
  permit()
  const comments = await api.comments(repo, number, "1970-01-01T00:00:00Z")
  permit()
  const events = (await api.issueEvents(repo, number)).filter(event => tracked.has(event.event))
  permit()
  const references = (await api.timeline(repo, number)).filter(event => event.event === "cross-referenced")
  permit()
  const { body: current } = await api.get(route)
  check(!current?.pull_request && current?.number === number && body(current.body) && fingerprint(issueKey(current)) === fingerprint(issueKey(listed)))
  const within = at => time(at) && Date.parse(at) <= Date.parse(current.updated_at)
  check(comments.length === current.comments && unique(comments.map(item => item.id), id) &&
    comments.every(item => within(item.updated_at) && typeof item.body === "string" && item.user?.login))
  const versions = Object.fromEntries(comments.map(comment => [comment.id, commentKey(comment)]))
  const eventIds = events.map(event => event.id)
  const refs = references.map(referenceKey)
  check(unique(eventIds, id) && events.every(event => within(event.created_at)))
  // GitHub adds mentions to the timeline without advancing the mentioned issue's updated_at.
  check(unique(refs, hash) && references.every(event => time(event.created_at) && id(event.source?.issue?.id)))
  const reopens = events.filter(event => event.event === "reopened").length
  const snapshot = { issueId: current.id, edits, comments: versions, events: eventIds, references: refs, reopens,
    proof: fingerprint([issueKey(current), versions, events.map(event => fingerprint(event)).sort(), refs, page.edits.map(edit => fingerprint(edit)).sort()]) }
  return { snapshot, comments, events, references, added }
}

export async function pickupSnapshot(api, repo, issue, before, affordable, botReport) {
  const prior = before?.snapshot
  check(id(issue.id) && typeof issue.node_id === "string" && issue.node_id && typeof issue.title === "string" &&
    time(issue.updated_at) && ["open", "closed"].includes(issue.state) && (!before || prior?.issueId === issue.id))
  const result = await read(api, repo, issue, prior, affordable)
  const { snapshot } = result
  const previousEvents = new Set(prior?.events)
  const previousRefs = new Set(prior?.references)
  const currentEvents = new Set(snapshot.events)
  const currentRefs = new Set(snapshot.references)
  check(!prior || (prior.events.every(key => currentEvents.has(key)) && prior.references.every(key => currentRefs.has(key)) &&
    snapshot.reopens >= prior.reopens + (before.goneAt !== undefined && issue.state === "open" ? 1 : 0)))
  // Re-read mutable history before accepting any transition, including a claim. A final issue count alone cannot detect an in-place edit.
  if (prior?.proof !== snapshot.proof) {
    const second = await read(api, repo, issue, prior, affordable)
    check(second.snapshot.proof === snapshot.proof)
  }
  // Verify the raw reads above. Compare the meaning of the same bot's adjacent reports only after they agree.
  const changes = result.comments.filter(comment => {
    const previous = prior?.comments[comment.id]
    const raw = snapshot.comments[comment.id]
    const report = botReport(comment)
    if (report !== undefined) snapshot.comments[comment.id] = fingerprint([comment.id, comment.user.login.toLowerCase(), report])
    return previous !== raw && previous !== snapshot.comments[comment.id]
  })
  return {
    ...result,
    changes,
    newEvents: result.events.filter(event => !previousEvents.has(event.id)),
    newReferences: result.references.filter(event => !previousRefs.has(referenceKey(event))),
  }
}

// What a fresh agent could start on now, in order, and what everything else waits for: the cards of the desks in a `work` config, open issues
// no unfinished card has, and our own open pull requests that stopped moving. Reads the published desks and GitHub, and changes neither.
import { execFile, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { dateAhead, readIssueWait, readWait } from "../desk/waits.js"
import { reviewPulls, reviewsOf, soleReview } from "../desk/review-pulls.js"
import { SETTLED } from "../desk/steps.js"
import { openRows, rankedCards, TELL } from "../tools/ready.js"
import { ghLoopEnv } from "./gh-loop.js"
import { branchesIn } from "./issue-claims.js"
import { drainsHome, readStates, updateStates, writeStates } from "./poll-state.js"
import { BAD_CHECK_STATES } from "./pr-publication.js"
import { hashOf, readSeats } from "./seats.js"
import { stoppable } from "./spawn-git-sync.js"

const SECONDS = { debounceSeconds: 5, settleSeconds: 60, roomRetrySeconds: 30, heartbeatSeconds: 180, staleSeconds: 600, retrySeconds: 60, retryMaxSeconds: 3600, githubSeconds: 120, startSeconds: 60, silentSeconds: 7200, savedSeconds: 180, unsureSeconds: 60, undecidedSeconds: 25 }
export const WORKED = ["processing", "validating"]
const HOLDS = ["blocked", "waiting"]
// How long somebody's issue or pull request counts as being worked on after its last push or comment. A claim on GitHub lapses then too.
const BUSY_MS = 2 * 3_600_000
// GitHub decides nearly all within half a minute, but has left some undecided for hours. Those need somebody to look.
const UNDECIDED_MS = 30 * 60_000
// After this long without a look, GitHub may have decided and begun again.
const UNSEEN_MS = 10 * 60_000

export const workHome = (env) => path.join(path.dirname(drainsHome({ env })), "work")
export const cardName = (id) => `card-${hashOf(id).slice(0, 12)}`
/** What this machine notes of `id`, whose folder's name doesn't say it. Without desks, also the last worker it saw end, its agent included. One that was killed isn't noted, because its agent may live on. */
export const noteFile = (env, id) => path.join(workHome(env), `${cardName(id)}.json`)
export const endedWorker = (env, id) => readStates(noteFile(env, id)).worker
// How many agents really started on this machine since the last one on an issue with the label of the config's `turn`. Each worker writes its own start, so it counts over a restart of `serve` too.
const turnFile = (env) => path.join(workHome(env), "turn.json")
const startsOf = (env) => readStates(turnFile(env)).starts ?? 0
export const noteStarts = (env, next) => updateStates(turnFile(env), (states) => {
  states.starts = next(states.starts ?? 0)
  return { write: true }
})
/** How many others start before the next turn of `config.turn`. */
export const beforeTurn = (config, env) => Math.max(0, config.turn.every - 1 - startsOf(env))
/** What a program that failed had to say. */
export const saidBy = ({ stderr, error, status }) => [stderr, error?.message, `exit ${status}`].find(Boolean).trim()
/** How long work waits after `fails` tries in a row that got no further. */
export const waitMs = (config, fails) => Math.min(config.retryMaxSeconds, config.retrySeconds * 2 ** (fails - 1)) * 1000
const iso = (at) => new Date(at).toISOString()

/** What a card asks for, short enough for a seat's record, and whether the worker of `record` was asked for all of it, so that it's still the same work. */
export const asksOf = ({ open, quotes }) => [...open, ...quotes].map((words) => hashOf(words).slice(0, 8))
export const sameWork = (record, asks) => asks.every((ask) => record?.asked?.includes(ask))

/** The config in `file`, with `~/` written out and the times it leaves out filled in. */
export function readConfig(file) {
  let config
  try {
    config = JSON.parse(readFileSync(file, "utf8"), (_, value) => (typeof value === "string" ? value.replace(/^~(?=\/)/u, os.homedir()) : value))
  } catch (error) {
    throw new AxError({ code: "work-config-unreadable", exit: 2, thing: "work", problem: `${file} can't be read as JSON: ${error.message}`, fix: "pass --config <file>, as plugins/desk/docs/work.md describes" })
  }
  return { ...SECONDS, host: os.hostname(), desks: [], watch: [], reach: "https://api.github.com/", ...config, turn: config.turn && { every: 20, ...config.turn } }
}

/** Git, with `thing` named when it fails. */
export function runGit(args, { env, thing, allowFailure = false, timeout, input }) {
  const done = stoppable(spawnSync)("git", args, { encoding: "utf8", input, env: { ...env, GIT_TERMINAL_PROMPT: "0" }, timeout, maxBuffer: 1 << 28, windowsHide: true })
  if (done.status !== 0 && !allowFailure) throw new AxError({ code: "work-desk-unreadable", exit: 2, thing: "work", problem: `${thing} can't be reached: ${saidBy(done)}`, fix: `see that git ls-remote ${thing} works on this machine` })
  return done
}

/** Has `make` fill the folder `dir` once. Others may be at it too, so each fills one of its own, and the first to put it there wins. */
function makeOnce(dir, make) {
  if (existsSync(dir)) return
  mkdirSync(path.dirname(dir), { recursive: true })
  const fresh = mkdtempSync(`${dir}.`)
  make(fresh)
  try { renameSync(fresh, dir) } catch { rmSync(fresh, { recursive: true, force: true }) }
}

/** An empty repository on this machine whose `origin` is `repo`, for refs that need none of its files. Its address is given each time, so no Git settings are written. */
export function openRefs(repo, env) {
  const dir = path.join(workHome(env), "refs")
  makeOnce(dir, (fresh) => runGit(["init", "-q", fresh], { env, thing: repo, timeout: 60_000 }))
  const git = (args, { allowFailure, extra } = {}) => runGit(["-C", dir, "-c", `remote.origin.url=${repo}`, "-c", "user.name=Desk", "-c", "user.email=desk@localhost", ...args], { env: { ...env, ...extra }, thing: repo, allowFailure, timeout: 60_000 })
  return { git }
}

/** A small clone of a published desk, made once: `git` runs in it, `published()` fetches and gives the newest commit. */
export function openDesk({ repo, branch }, env, limit = () => 60_000) {
  const dir = path.join(workHome(env), `desk-${hashOf(`${repo} ${branch}`).slice(0, 12)}`)
  const run = (args, { allowFailure, extra, timeout = limit() } = {}) => runGit(args, { env: { ...env, ...extra }, thing: repo, allowFailure, timeout })
  makeOnce(dir, (fresh) => {
    run(["clone", "-q", "--filter=blob:none", "--no-checkout", "--no-tags", "--single-branch", "--branch", branch, repo, fresh], { timeout: 600_000 })
    writeFileSync(path.join(fresh, ".git", "info", "sparse-checkout"), "/*/*/task.md\n/desks/*/*/*/task.md\n")
  })
  const git = (args, options) => run(["-C", dir, "-c", "user.name=Desk", "-c", "user.email=desk@localhost", ...args], options)
  const tracked = `refs/remotes/origin/${branch}`
  const published = () => {
    const commit = git(["ls-remote", "origin", `refs/heads/${branch}`]).stdout.split("\t")[0]
    if (git(["rev-parse", tracked]).stdout.trim() === commit) return commit
    git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--refmap=", "origin", commit])
    git(["update-ref", tracked, commit], { allowFailure: true })
    return commit
  }
  /** The published file `name`, or null when it isn't there. */
  const read = (name) => {
    const file = `${published()}:${name}`
    return git(["ls-tree", ...file.split(":")]).stdout === "" ? null : git(["show", file]).stdout
  }
  /** Calls `use` with a folder that holds every published card, each look its own, so looks never share an index. */
  const withCards = async (use) => {
    const commit = published()
    const root = mkdtempSync(path.join(os.tmpdir(), "desk-work-"))
    try {
      git(["-c", "core.sparseCheckout=true", "-c", "core.sparseCheckoutCone=false", "read-tree", "--reset", "-u", commit], { timeout: 600_000, extra: { GIT_WORK_TREE: root, GIT_INDEX_FILE: path.join(root, ".index") } })
      return await use(root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  /** When something in a card's folder was last published. */
  const changedAt = (card) => Number(git(["log", "-1", "--no-renames", "--format=%ct", tracked, "--", card]).stdout) * 1000
  return { git, read, withCards, changedAt }
}

/** Why nothing may run now, or null: a person's stop, published on one of the desks. */
export function stopOf(desks) {
  const said = desks.map((desk) => desk.read("_meta/work-stopped.md")).find((text) => text !== null)
  return said === undefined ? null : `everything is stopped: ${said.replace(/\s+/gu, " ").trim()}`
}

const REVIEW = "state submittedAt commit{oid}"
const PULL = `fragment pull on PullRequest{id number title body state url createdAt viewerDidAuthor headRefName headRefOid isDraft mergeable repository{nameWithOwner viewerPermission} labels(first:30){nodes{name}}
 latestOpinionatedReviews(first:20){pageInfo{hasNextPage} nodes{${REVIEW}}} viewerLatestReview{submittedAt}
 queued:timelineItems(last:1,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT]){nodes{... on AddedToMergeQueueEvent{createdAt}}}
 unqueued:timelineItems(last:1,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{createdAt reason}}}
 autoMergeRequest{enabledAt} mergeQueueEntry{state} mergeCommit{oid} comments(last:30){pageInfo{hasPreviousPage} nodes{body createdAt updatedAt viewerDidAuthor author{__typename}}} reviewThreads(first:50){pageInfo{hasNextPage} nodes{isResolved}}
 commits(last:1){nodes{commit{committedDate statusCheckRollup{id state}}}} closingIssuesReferences(first:5){nodes{number state repository{nameWithOwner}}}}`
const checksOf = (number, after = "") => `... on StatusCheckRollup{
 contexts(first:100${after}){pageInfo{hasNextPage endCursor} nodes{
 ... on CheckRun{isRequired(pullRequestNumber:${number}) conclusion completedAt checkSuite{databaseId workflowRun{workflow{id}}}}
 ... on StatusContext{isRequired(pullRequestNumber:${number}) state createdAt}}}}`
const CHECKS = `query($id:ID!,$number:Int!,$endCursor:String){node(id:$id){${checksOf("$number", ",after:$endCursor")}}}`
const search = (size, nodes) => `query($q:String!,$endCursor:String){search(query:$q,type:ISSUE,first:${size},after:$endCursor){issueCount pageInfo{hasNextPage endCursor} nodes{${nodes}}}}`
// A page of this costs 1 point of GitHub's hourly allowance. With everything in ISSUES it would cost 5.
const LISTED = search(100, "... on Issue{id number createdAt updatedAt repository{nameWithOwner} closedByPullRequestsReferences(first:5,includeClosedPrs:false){nodes{number repository{nameWithOwner}}}}")
const ISSUES = "query($ids:[ID!]!){nodes(ids:$ids){... on Issue{id updatedAt title body state url authorAssociation assignees(first:1){totalCount} labels(first:30){nodes{name}} comments(last:30){pageInfo{hasPreviousPage startCursor} nodes{body updatedAt viewerDidAuthor authorAssociation author{__typename}}} timelineItems(last:1,itemTypes:[REOPENED_EVENT]){nodes{... on ReopenedEvent{createdAt}}}}}}"
const PULLS = `${search(50, "__typename ...pull")} ${PULL}`
const refOf = (node) => `${node.repository.nameWithOwner}#${node.number}`
/** When an issue or pull request was made, or last reopened. */
const sinceOf = (node) => node.timelineItems?.nodes[0]?.createdAt ?? node.createdAt

// Not spawnSync: a big search takes a minute, and `work serve` has to hear its workers meanwhile.
export async function gh(args, env, { partial = false } = {}) {
  const asked = promisify(execFile)("gh", ["api", ...args], { encoding: "utf8", env: ghLoopEnv(env, "work"), timeout: 120_000, maxBuffer: 1 << 28, windowsHide: true })
  asked.child.stdin?.end()
  const done = await asked.catch((error) => error)
  if (done instanceof Error && !(partial && done.stdout?.startsWith("{"))) throw new AxError({ code: "work-github-unreadable", exit: 2, thing: "work", problem: `GitHub couldn't be read: ${saidBy({ stderr: done.stderr, error: done })}`, fix: "see that gh auth status is fine on this machine" })
  return JSON.parse(done.stdout)
}
/** Everything a search finds, newest first. GitHub gives 1,000 at most, so what's older is asked for again. */
async function searched(query, q, env, problems) {
  const found = new Map()
  let total
  for (let older = ""; ;) {
    const pages = await gh(["graphql", "--paginate", "--slurp", "-f", `query=${query}`, "-f", `q=${q} sort:created-desc${older}`], env)
    const nodes = pages.flatMap((page) => page.data.search.nodes)
    const before = found.size
    for (const node of nodes) found.set(refOf(node), node)
    total ??= pages[0].data.search.issueCount
    if (found.size === before || !(total > found.size)) break
    older = ` created:<=${nodes.at(-1).createdAt}`
  }
  // A few are closed while the search runs.
  if (total > found.size + 5) problems.push(`GitHub gave ${found.size} of ${total} for ${q}`)
  return [...found.values()]
}

/** The open issues of a search. Only those that changed since this machine last read them are read in full; the rest come from a file. */
async function readIssues(q, env, problems) {
  const file = path.join(workHome(env), "issues.json")
  const saved = readStates(file)
  const kept = saved.query === ISSUES ? saved.issues : {}
  const listed = await searched(LISTED, `${q} is:issue is:open`, env, problems)
  // A label put on within seconds of another change leaves the issue's date as it was, so one read that soon is read again. The day is for any other change that does.
  const unchanged = ({ id, updatedAt }) => kept[id]?.updatedAt >= updatedAt && kept[id].readAt > Math.max(Date.parse(updatedAt) + 60_000, Date.now() - 86_400_000)
  const changed = listed.filter((issue) => !unchanged(issue))
  for (let at = 0; at < changed.length; at += 100) {
    const readAt = Date.now()
    const some = changed.slice(at, at + 100)
    // A refusal, such as for a used-up allowance, has only a message.
    const { data, message, errors = data ? [] : [{ message }] } = await gh(["graphql", "-f", `query=${ISSUES}`, ...some.flatMap(({ id }) => ["-f", `ids[]=${id}`])], env, { partial: true })
    const failed = errors.find(({ type }) => type !== "NOT_FOUND")
    if (failed) throw new AxError({ code: "work-github-unreadable", exit: 2, thing: "work", problem: `GitHub refused to give the issues in full: ${failed.message}`, fix: "try work ready again, after GitHub's hourly allowance resets if it was used up" })
    // The search can still list an issue that was deleted or moved. That one has no state, so it's left out below.
    some.forEach(({ id }, index) => { kept[id] = { ...data.nodes[index], readAt } })
  }
  try {
    writeStates(file, { query: ISSUES, issues: Object.fromEntries(listed.map(({ id }) => [id, kept[id]])) })
  } catch (error) {
    problems.push(`what GitHub said couldn't be kept: ${error.message}`)
  }
  return listed.map((issue) => ({ ...issue, ...kept[issue.id] })).filter(({ state }) => state === "OPEN")
}

/** What GitHub says of each `owner/repo#number`: an issue or pull request, or null when there is none. One it couldn't tell is left out. */
export async function readRefs(refs, env, issueFields = "number title state url") {
  const known = new Map()
  for (let at = 0; at < refs.length; at += 40) {
    const some = refs.slice(at, at + 40).map((ref) => ({ ref, parts: /^(.+)\/(.+)#(\d+)$/u.exec(ref) }))
    const fields = `issueOrPullRequest(number:$){__typename ... on Issue{${issueFields}} ...pull} releases(first:30,orderBy:{field:CREATED_AT,direction:DESC}){nodes{tagName isDraft}}`
    const asked = some.map(({ parts: [, owner, name, number] }, index) => `a${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${fields.replace("$", number)}}`)
    const { data, errors = [] } = await gh(["graphql", "-f", `query=query{${asked.join(" ")}} ${PULL}`], env, { partial: true })
    const unsure = new Set(errors.filter(({ type }) => type !== "NOT_FOUND").map(({ path: where }) => where?.[0]))
    some.forEach(({ ref }, index) => {
      const found = data?.[`a${index}`]
      if (!data || unsure.has(undefined) || unsure.has(`a${index}`)) return
      known.set(ref, found?.issueOrPullRequest ? { ...found.issueOrPullRequest, releases: found.releases.nodes } : null)
    })
  }
  return known
}

// Unlike the search, a worker can read every page of the one issue it took.
const issuePages = { labels: "name", comments: "body updatedAt", closedByPullRequestsReferences: "number repository{nameWithOwner}" }
const pageOf = (field, after) => `${field}(first:100${field === "closedByPullRequestsReferences" ? ",includeClosedPrs:false" : ""}${after ? `,after:${JSON.stringify(after)}` : ""}){pageInfo{hasNextPage endCursor} nodes{${issuePages[field]}}}`
async function readIssue(id, env) {
  const fields = Object.keys(issuePages)
  const read = async (what) => (await readRefs([id], env, what)).get(id)
  const found = await read(`number url body state repository{nameWithOwner} ${fields.map((field) => pageOf(field)).join(" ")}`)
  if (found?.__typename !== "Issue" || found.state !== "OPEN") return found
  for (const field of fields) {
    let page = found[field]
    while (page.pageInfo.hasNextPage) {
      page = (await read(pageOf(field, page.pageInfo.endCursor)))[field]
      found[field].nodes.push(...page.nodes)
    }
  }
  return found
}

/** When the first required check that is red now failed, or false. A previous run's jobs can stay in the rollup, even appearing after the current suite's jobs. */
function requiredFailure(checks) {
  const workflow = (check) => check.checkSuite?.workflowRun?.workflow?.id
  const latest = new Map()
  for (const check of checks) {
    const key = workflow(check)
    if (key) latest.set(key, Math.max(latest.get(key) ?? 0, check.checkSuite.databaseId))
  }
  const red = checks.filter((check) => check.isRequired && BAD_CHECK_STATES.includes(check.conclusion ?? check.state) &&
    (!workflow(check) || latest.get(workflow(check)) === check.checkSuite.databaseId))
  return red.length > 0 && Math.min(...red.map(({ completedAt, createdAt }) => Date.parse(completedAt ?? createdAt) || 1))
}

async function readChecks(id, number, env) {
  const pages = await gh(["graphql", "--paginate", "--slurp", "-f", `query=${CHECKS}`, "-f", `id=${id}`, "-F", `number=${number}`], env)
  return pages.flatMap((page) => page.data.node.contexts.nodes)
}

function failedRollup(pull) {
  const rollup = pull.commits.nodes[0]?.commit.statusCheckRollup
  return ["FAILURE", "ERROR"].includes(rollup?.state) ? rollup : null
}

/** Follow cancellations in workflow order. A later push mustn't hide an earlier replacement's result. */
async function readRun(ref, env) {
  const run = await gh([`repos/${ref}`], env).catch((error) => { if (error.message.includes("HTTP 404")) return null; throw error })
  if (!run) return null
  const stateOf = ({ status, head_sha: head }) => ({ state: status === "completed" ? "CLOSED" : "OPEN", head })
  if (run.conclusion !== "cancelled" || !run.head_branch || !run.head_repository) return stateOf(run)
  const repo = ref.split("/").slice(0, 2).join("/")
  const query = new URLSearchParams({ branch: run.head_branch, event: run.event, created: `>=${run.created_at}`, per_page: 100, exclude_pull_requests: true })
  let next
  let until
  for (;;) {
    const pages = await gh([`repos/${repo}/actions/workflows/${run.workflow_id}/runs?${query}`, "--paginate", "--slurp"], env)
    const runs = pages.flatMap((page) => page.workflow_runs)
    const later = runs.filter((other) => other.workflow_id === run.workflow_id && other.event === run.event && other.head_branch === run.head_branch &&
      other.head_repository?.id === run.head_repository.id && other.run_number > run.run_number).sort((a, b) => a.run_number - b.run_number)
    next = later.find((other) => other.status !== "completed" || other.conclusion !== "cancelled") ?? next ?? later.at(-1)
    // GitHub caps filtered searches at 1,000, newest first. Include the boundary second again so ties aren't lost.
    if (runs.length < 1000 && runs.length === pages[0].total_count) break
    const oldest = runs.at(-1)?.created_at
    if (runs.length < 1000 || !oldest || (until && oldest >= until)) throw new AxError({ code: "work-github-unreadable", exit: 2, thing: ref, problem: "GitHub didn't return all the later runs", fix: "check the workflow and name the run to wait for" })
    until = oldest
    query.set("created", `${run.created_at}..${until}`)
  }
  if (!next) return stateOf(run)
  return { ...stateOf(next), replacement: `${repo}/actions/runs/${next.id} (replaced ${ref})` }
}

async function readAll(node, field, fields, env) {
  const query = `query($id:ID!,$endCursor:String){node(id:$id){... on ${node.__typename}{${field}(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{${fields}}}}}}`
  const pages = await gh(["graphql", "--paginate", "--slurp", "-f", `query=${query}`, "-f", `id=${node.id}`], env)
  return pages.flatMap((page) => page.data.node[field].nodes)
}

/** A thread or a reply outside the search result can change whose turn it is. */
async function readReviews(pull, env) {
  const all = (field, fields) => readAll(pull, field, fields, env)
  if (pull.reviewThreads.pageInfo?.hasNextPage) pull.reviewThreads.nodes = await all("reviewThreads", "isResolved")
  if (pull.latestOpinionatedReviews?.pageInfo?.hasNextPage) pull.latestOpinionatedReviews.nodes = await all("latestOpinionatedReviews", REVIEW)
  if (pull.comments?.pageInfo?.hasPreviousPage && unanswered(pull)) pull.replies = await all("comments", "createdAt viewerDidAuthor")
}

const undecided = (pull) => pull.state === "OPEN" && !pull.mergeQueueEntry && pull.mergeable === "UNKNOWN"
// Its issue was read before it merged, so that can still look open.
const justMerged = (pull) => pull?.askedAgain && pull.state === "MERGED"
const AGAIN = "query($ids:[ID!]!){nodes(ids:$ids){... on PullRequest{id state mergeable mergeCommit{oid} mergeQueueEntry{state} autoMergeRequest{enabledAt}}}}"
/**
 * Asks again about the open `pulls` of which GitHub hasn't worked out yet whether they conflict, as after each change to their base, until it has or `seconds` are over.
 * Since when one is undecided is kept in a file, because `ready`, `serve` and `run` each look for themselves.
 */
async function readUndecided(pulls, env, attempt, { now, seconds = SECONDS.undecidedSeconds }) {
  const open = pulls.filter((pull) => pull?.__typename === "PullRequest" && pull.state === "OPEN" && !pull.askedAgain)
  for (const pull of open) pull.askedAgain = true
  const file = path.join(workHome(env), "undecided.json")
  const fresh = (entry) => entry?.seen > now - UNSEEN_MS
  const isLong = (entry) => fresh(entry) && now - entry.since >= UNDECIDED_MS
  const kept = readStates(file)
  const until = Date.now() + seconds * 1000
  const first = open.filter(undecided)
  for (let left = first; left.length > 0;) {
    // One that has been undecided for long is asked about along with the others, but not waited for.
    const waits = !left.every(({ id }) => isLong(kept[id]))
    if (waits) await sleep(Math.max(0, Math.min(5000, until - Date.now())))
    const answered = await attempt(async () => {
      for (let at = 0; at < left.length; at += 100) {
        const some = left.slice(at, at + 100)
        const { data, message } = await gh(["graphql", "-f", `query=${AGAIN}`, ...some.flatMap(({ id }) => ["-f", `ids[]=${id}`])], env, { partial: true })
        if (!data?.nodes) throw new AxError({ code: "work-github-unreadable", exit: 2, thing: "work", problem: `GitHub refused to say which pull requests have a conflict: ${message}`, fix: "try work ready again, after GitHub's hourly allowance resets if it was used up" })
        some.forEach((pull, index) => Object.assign(pull, data.nodes[index]))
      }
      return true
    })
    left = left.filter(undecided)
    if (answered !== true || !waits || Date.now() >= until) break
  }
  const both = new Set([...first, ...open.filter(({ id }) => kept[id])])
  if (both.size === 0) return
  // Another process may have written the file meanwhile, so only these change.
  await attempt(async () => updateStates(file, (states) => {
    for (const [id, entry] of Object.entries(states)) if (!fresh(entry)) delete states[id]
    for (const pull of both) {
      if (undecided(pull)) {
        states[pull.id] = { since: states[pull.id]?.since ?? now, seen: now }
        pull.undecidedLong = isLong(states[pull.id])
      } else delete states[pull.id]
    }
    return { write: true }
  }, { create: true }))
}

/** Puts what GitHub says of `names` in `refs`, workflow runs too. What couldn't be read stays out. */
async function readInto(refs, names, env, attempt, times) {
  const runs = names.filter((name) => !name.includes("#"))
  for (const [ref, found] of await attempt(() => readRefs(names.filter((name) => name.includes("#")), env))) refs.set(ref, found)
  await readUndecided([...refs.values()], env, attempt, times)
  // Searches and direct reads share the verdict until the next GitHub poll.
  const open = [...refs.values()].filter((pull) => pull?.__typename === "PullRequest" && pull.state === "OPEN" && !pull.mergeQueueEntry && pull.mergeable !== "CONFLICTING")
  for (const pull of open.filter((one) => isTheirs(one) && one.reviewsRead === undefined)) {
    pull.reviewsRead = false
    await attempt(async () => { await readReviews(pull, env); pull.reviewsRead = true })
  }
  for (const pull of open) if (pull.requiredFailure === undefined) pull.requiredFailure = queueFailure(pull)
  const failed = open.filter((pull) => (pull.autoMergeRequest || setToMerge(pull)) && pull.requiredFailure === undefined && failedRollup(pull))
  for (let at = 0; at < failed.length; at += 20) {
    const some = failed.slice(at, at + 20)
    // Together they cost as much as one. Those it can't tell, or that have more checks, are asked one by one.
    const { data } = await gh(["graphql", "-f", `query=query{${some.map((pull, index) => `a${index}:node(id:${JSON.stringify(failedRollup(pull).id)}){${checksOf(pull.number)}}`).join(" ")}}`], env).catch(() => ({}))
    for (const [index, pull] of some.entries()) {
      const first = data?.[`a${index}`]?.contexts
      // A failed read leaves the checks unknown for this poll, but not the rest of the pull request.
      pull.requiredFailure = null
      await attempt(async () => { pull.requiredFailure = requiredFailure(first && !first.pageInfo.hasNextPage ? first.nodes : await readChecks(failedRollup(pull).id, pull.number, env)) })
    }
  }
  for (const run of runs) await attempt(async () => refs.set(run, await readRun(run, env)))
}

/** The newest commit under `prefix` for each of `refs`, where claims are kept, or null. By number, because GitHub's GraphQL lists no refs but branches and tags. */
async function readClaims(refs, prefix, env, { worker, card = false } = {}) {
  // Before a release comes the claim it gave back, and before the claim of `worker` that release.
  const before = (more = "") => ` parents(first:1){nodes{committedDate message${more}}}`
  const previous = before(worker ? before() : "")
  // A card can name work outside the search, so ask for its claim comments too. Windows allows 32,767 characters for a whole command: 150 claims alone are about 22,000.
  const size = card ? 40 : 150
  const parts = Array.from({ length: Math.ceil(refs.length / size) }, (_, at) => refs.slice(at * size, at * size + size))
  return (await Promise.all(parts.map(async (some) => {
    const asked = some.map((ref, index) => {
      const [, owner, name, number] = /^(.+)\/(.+)#(\d+)$/u.exec(ref)
      const commit = prefix ? `object(expression:${JSON.stringify(prefix + number)}){... on Commit{committedDate message${previous}}}` : ""
      const comments = "id __typename comments(last:30){pageInfo{hasPreviousPage} nodes{body updatedAt viewerDidAuthor}}"
      const discussion = card ? `issueOrPullRequest(number:${number}){... on Issue{${comments}} ... on PullRequest{${comments}}}` : ""
      return `a${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${commit}${discussion}}`
    })
    const { data, errors = [] } = await gh(["graphql", "-f", `query=query{${asked.join(" ")}}`], env, { partial: card })
    const unsure = new Set(errors.filter(({ type, path }) => type !== "NOT_FOUND" || path?.[1] !== "issueOrPullRequest").map(({ path }) => path?.[0]))
    return some.flatMap((ref, index) => {
      const alias = `a${index}`
      const found = data?.[alias]
      if (!found || unsure.has(undefined) || unsure.has(alias)) return []
      const claim = found.object ?? null
      // A claim we just took can't account for an earlier push. The claim before ours can.
      return [[ref, worker && claim?.message.includes(`<!-- ouro-claim: ${worker} -->`) ? claim.parents.nodes[0] : claim, found.issueOrPullRequest]]
    })
  }))).flat()
}

/** Whether only the maintainers of somebody else's repository can merge `pull`. */
const isTheirs = (pull) => ["READ", "TRIAGE"].includes(pull.repository.viewerPermission)
/** Whether `pull` is set to merge, or was when it left the merge queue: GitHub clears auto-merge then. A commit since the queue has to be set again. */
const setToMerge = (pull) => !pull.isDraft && Boolean(pull.autoMergeRequest || pull.queued?.nodes[0]?.createdAt > pull.commits.nodes[0]?.commit.committedDate)
/** When the merge queue dropped `pull` over a failed check, or undefined. The queue checks a commit of its own, so the pull request's own checks can all be green. */
function queueFailure(pull) {
  const left = pull.unqueued?.nodes[0]
  return !pull.autoMergeRequest && setToMerge(pull) && left?.reason === "failed_checks" && left.createdAt > pull.queued.nodes[0].createdAt ? Date.parse(left.createdAt) : undefined
}
const automatic = (pull) => pull.autoMergeRequest || pull.mergeQueueEntry
const going = (pull) => (automatic(pull) ? "merges by itself" : "waits for its maintainers")
/** Whether a reviewer still asks for changes, with no commit or comment of ours since. */
function unanswered(pull) {
  const comments = pull.replies ?? pull.comments?.nodes ?? []
  const ours = [pull.commits.nodes[0]?.commit.committedDate, pull.viewerLatestReview?.submittedAt, ...comments.filter((comment) => comment.viewerDidAuthor).map(({ createdAt }) => createdAt)].filter(Boolean).map(Date.parse)
  return (pull.latestOpinionatedReviews?.nodes ?? []).some(({ state, submittedAt, commit }) => state === "CHANGES_REQUESTED" && (!commit || commit.oid === pull.headRefOid) && Date.parse(submittedAt) > Math.max(...ours))
}

const UNREAD = "GitHub couldn't be read"
const UNDECIDED = "GitHub can't tell yet whether it has a conflict"
/** Why a pull request stopped, null when it needs no work from us, or undefined when that isn't known, for the reason `unsureOf` gives. */
function stoppedBy(pull) {
  if (pull.state !== "OPEN") return pull.state === "MERGED" ? "is merged" : "was closed"
  if (pull.mergeQueueEntry) return null
  if (pull.mergeable === "CONFLICTING") return "has a conflict"
  if (pull.autoMergeRequest ? pull.requiredFailure : failedRollup(pull)) return "failed a check"
  if (pull.requiredFailure) return "failed a check in the merge queue"
  if (pull.reviewThreads.nodes.some((thread) => !thread.isResolved)) return "has an open review comment"
  if (isTheirs(pull)) {
    if (pull.isDraft) return "is still a draft"
    if (pull.reviewsRead === false) return undefined
    if (unanswered(pull)) return "was asked for changes"
  }
  if (pull.requiredFailure === null) return undefined
  if (!pull.autoMergeRequest && !isTheirs(pull)) return `is open and nothing will merge it${undecided(pull) ? `, and ${UNDECIDED}` : ""}`
  if (!undecided(pull)) return null
  return pull.undecidedLong ? "has waited over half an hour for GitHub to tell whether it has a conflict" : undefined
}
const unsureOf = (pull) => (pull && undecided(pull) && pull.reviewsRead !== false && pull.requiredFailure !== null ? UNDECIDED : UNREAD)

/** When the stopped pull request among `pulls` that was left longest got its last commit, or Infinity without one. */
const leftSince = (pulls) => Math.min(...pulls.filter((pull) => pull?.state === "OPEN" && stoppedBy(pull)).map((pull) => Date.parse(pull.commits.nodes[0]?.commit.committedDate ?? pull.createdAt)))

/** What is still ahead of `wait`, or null when it's over. Closed without merging is over too: nothing more would come. */
async function ahead(wait, { refs, now, env, branch, needsWork, own }) {
  if (wait.at !== undefined) return wait.at > now ? iso(wait.at) : null
  const { ref, tag } = wait
  const found = refs.get(ref)
  if (found === undefined) return `${ref} (${UNREAD})`
  if (found === null) return null
  // Its own pull request that stopped is work for the card or issue, so there's nothing to wait for.
  if (found.state === "OPEN") {
    if (found.headRefName !== branch && !own.some((one) => one.toLowerCase() === ref.toLowerCase())) return found.replacement ?? ref
    const stopped = stoppedBy(found)
    if (stopped === null && !automatic(found)) return needsWork ? null : `${ref}, which ${going(found)}`
    return stopped === undefined ? `${ref} (${unsureOf(found)})` : stopped ? null : ref
  }
  if (!tag || found.state !== "MERGED") return null
  const glob = new RegExp(`^${tag.split("*").map((part) => part.replace(/[\\^$.|?+()[\]{}]/gu, "\\$&")).join(".*")}$`, "u")
  if (!found.releases) return `the release of ${ref} (${UNREAD})`
  const release = found.releases.find(({ tagName, isDraft }) => !isDraft && glob.test(tagName))
  try {
    const { status } = release ? await gh([`repos/${ref.split("#")[0]}/compare/${found.mergeCommit.oid}...${encodeURIComponent(release.tagName)}?per_page=1`], env) : {}
    return ["ahead", "identical"].includes(status) ? null : `the release of ${ref} in ${tag}`
  } catch {
    return `the release of ${ref} (${UNREAD})`
  }
}

/** What of `waits` isn't over yet, in words. */
const stillAhead = async (waits, known) => (await Promise.all(waits.map(async (wait) => {
  const left = wait.by <= known.now ? null : await ahead(wait, known)
  return left && wait.by ? `${left} or ${iso(wait.by)}` : left
}))).filter(Boolean)

/** Whether a date in `waits` has come. Then somebody has to look, which isn't the same as that it happened. */
const dateCame = (waits, now) => (waits ?? []).some(({ at, by = at }) => by <= now)
const CAME = "its date has come"

/** Tell the next worker which run to look at, even when the deadline came first. */
function runNote(waits, { refs, now }) {
  const runs = waits.map(({ ref, by }) => {
    if (!ref?.includes("/actions/runs/")) return null
    const found = refs.get(ref)
    if (found?.replacement) return found.replacement
    if (by <= now && found === undefined) return `${ref} (${UNREAD})`
    return by <= now && found?.state === "OPEN" ? ref : null
  }).filter(Boolean)
  return runs.length ? `; see ${runs.join(" and ")}` : ""
}

/** A request to close was met, but an unmerged pull request can't fulfil a request to merge. */
const lostMerges = (waits, { refs }) => waits.filter(({ ref, closes }) => !closes && refs.get(ref)?.__typename === "PullRequest" && refs.get(ref).state === "CLOSED").map(({ ref }) => ref)
const lostWait = (lost, look) => `waited for ${lost.join(" and ")}, closed without merging, so its wait can't end by itself${look ? `; ${CAME}` : ""}`

const rowsOf = (card) => openRows(card).map((row) => ({ ...row, ...readWait(row.evidence, row.repo ?? card.repos[0]?.name) }))
const cardRefs = (card) => rowsOf(card).flatMap(({ state, waits, names }) => [...(waits ?? []).flatMap(({ ref }) => ref ?? []), ...(state === "in review" ? names : [])])
const heldByStep = ({ names, waits, state }, { refs, now, branch, linkedPulls }) => {
  const has = (ref) => names.some((name) => name.toLowerCase() === ref.toLowerCase())
  const own = []
  const awaited = (waits ?? []).filter(({ ref }) => ref).flatMap(({ ref, by }) => {
    const pull = linkedPulls?.get(ref.toLowerCase()) ?? refs.get(ref)
    // A stopped review is the step's work even when the step also waits for it.
    if (pull?.__typename === "PullRequest" && (pull.headRefName === branch || (state === "in review" && has(ref) && soleReview(names, refs)))) own.push(ref)
    return [ref, ...(pull?.state === "OPEN" && !own.includes(ref) && !(by <= now) ? (pull.closingIssuesReferences?.nodes ?? []).map(refOf) : [])]
  }).map((ref) => ref.toLowerCase())
  return [...new Set([...own, ...names.filter((name) => !awaited.includes(name.toLowerCase()))])]
}
/** The issues and pull requests an unfinished card has: those its unfinished steps name, not those it only waits for, nor an issue whose pull request it waits for while that isn't the card's own. Without any, its next step is its one step. */
const heldBy = ({ rows, next, repos }, known) => {
  const left = (rows ?? []).filter((row) => !SETTLED.includes(row.state))
  return (left.length > 0 ? left : [{ evidence: next, repo: null }]).flatMap((row) => heldByStep({ state: row.state, ...readWait(row.evidence, row.repo ?? repos[0]?.name) }, known))
}

/** Cards can name work outside the issue search. The queue shares its cache; a dispatch always reads afresh. */
async function readCardClaims(names, prefix, env, attempt, claims = new Map()) {
  const unread = [...new Set(names)].filter((ref) => !claims.has(ref))
  await attempt(async () => {
    for (const [ref, claim, node] of await readClaims(unread, prefix, env, { card: true })) {
      if (node?.comments?.pageInfo?.hasPreviousPage && !latestClaim(null, node)) {
        await attempt(async () => {
          node.comments.nodes = await readAll(node, "comments", "body updatedAt viewerDidAuthor", env)
          claims.set(ref, latestClaim(claim, node))
        })
      } else claims.set(ref, latestClaim(claim, node))
    }
    const missing = unread.filter((ref) => !claims.has(ref))
    if (missing.length) throw new AxError({ code: "work-github-unreadable", exit: 2, thing: "work", problem: `GitHub returned an incomplete answer for claims on ${missing.join(", ")}`, fix: "check access to those repositories and try work ready again" })
  })
  return claims
}

const claimHolder = (claim) => /^\s*<!-- ouro-claim: (\S+) -->\s*$/mu.exec(claim?.message)?.[1]
function activeClaim(claim, now) {
  const at = claim && lapses(claim)
  const holder = claimHolder(claim)
  return at > now && holder && { holder, at }
}

/** `{ reason }` for a card to start on now, else `{ waits, at }`: what for, and the first date that could change it. `names` is what its ready steps name. */
async function judgeCard(card, known) {
  if (!WORKED.includes(card.status)) return { waits: `it is ${card.status}` }
  const judged = await judgeSteps(card, known)
  return card.waits_on.length > 0 ? { waits: `it waits for ${card.waits_on.join(", ")}`, names: judged.names } : judged
}

async function judgeSteps(card, known) {
  const open = rowsOf(card)
  if (open.length === 0) return { reason: "every step is settled, so it only has to be finished" }
  const rows = open.filter(({ id }) => id !== TELL)
  if (rows.length === 0) return { waits: `only ${TELL} is left, and a worker talks to nobody` }
  const waits = []
  const ready = []
  const claimed = []
  const dates = []
  const unsettled = (card.rows ?? []).filter((row) => !SETTLED.includes(row.state))
  for (const { id, state, evidence, depends_on: before = [], waits: named, names, cards, ended } of rows) {
    const what = id !== null ? `step ${id}` : card.rows === null ? "the next step" : "every step is settled, and the next step that's left"
    const holds = []
    for (const ref of heldByStep({ names, waits: named, state }, known)) {
      // Unlike an issue, a card takes no GitHub claim of its own before launch.
      if (!known.claims.has(ref)) holds.push(`the claim on ${ref} (${UNREAD})`)
      const claim = activeClaim(known.claims.get(ref), known.now)
      if (claim && !claim.holder.includes(known.branch)) {
        holds.push(`${claim.holder}'s claim on ${ref} to lapse at ${iso(claim.at)}`)
        dates.push(claim.at)
      }
    }
    if (holds.length) {
      claimed.push(`${what} waits for ${holds.join(" and ")}`)
      continue
    }
    if (cards.length > 0) {
      waits.push(`${what} waits for ${cards.join(" and ")}`)
      continue
    }
    if (state === "blocked" && named === null) {
      waits.push(`${what} is blocked: ${evidence}`)
      continue
    }
    // Somebody wanted a look by now, whatever its pull request does.
    const look = dateCame(named, known.now)
    const pulls = state === "in review" ? names.map((ref) => ({ ref, pull: known.refs.get(ref) })) : []
    // A wait for the card's own stopped pull request ends in ahead(), even if the wait was its only mention.
    const own = (named ?? []).map(({ ref }) => ({ ref, pull: known.refs.get(ref) })).filter(({ ref, pull }) => pull?.headRefName === known.branch && !pulls.some((one) => one.ref === ref))
    const blockers = [...pulls, ...own].filter(({ pull }) => pull?.__typename === "PullRequest" && pull.state === "OPEN" && stoppedBy(pull))
    let blocker = blockers.find(({ pull }) => !pull.isDraft) ?? blockers[0]
    // Whatever replaced it has to be found, and that is work.
    const lost = lostMerges(named ?? [], known)
    // With several it can't be told which one is the step's own.
    const alone = state === "in review" && soleReview(names, known.refs)
    const left = await stillAhead(named ?? [], { ...known, needsWork: Boolean(blocker) || lost.length > 0, own: alone ? blockers.map(({ ref }) => ref) : [] })
    // A draft alone can put a step in review before its prerequisites are done.
    if (blocker?.pull.isDraft && !look && !lost.length) {
      const first = unsettled.filter((row) => before.includes(row.id))
      // Don't make a draft wait for a step that needs that very draft to merge.
      const needed = first.flatMap((row) => readWait(row.evidence, row.repo ?? card.repos[0]?.name).waits ?? [])
      const circular = blockers.find(({ ref }) => needed.some((wait) => wait.ref?.toLowerCase() === ref.toLowerCase()))
      if (circular) blocker = circular
      else if (first.length > 0) left.push(`${first.map((row) => `step ${row.id}`).join(" and ")}, while ${blockers.map(({ ref }) => ref).join(" and ")} ${blockers.length > 1 ? "are drafts" : "is a draft"}`)
    }
    for (const { ref, pull } of pulls) {
      if (pull === undefined) left.push(`${ref} (${UNREAD})`)
      else if (pull?.__typename === "PullRequest" && !blocker && !look) {
        const stopped = stoppedBy(pull)
        if (stopped === undefined) left.push(`${ref} (${unsureOf(pull)})`)
        else if (stopped === null) {
          if (!automatic(pull) && lost.length > 0) continue
          if (pull.headRefName === known.branch && named?.some((wait) => wait.ref === ref)) continue
          left.push(`${ref}, which ${going(pull)}`)
        }
      }
    }
    if (left.length > 0) {
      waits.push(`${what} waits for ${left.join(" and ")}`)
      continue
    }
    const runs = runNote(named ?? [], known)
    const stopped = blocker ?? pulls.find(({ pull }) => pull?.__typename === "PullRequest" && stoppedBy(pull))
    let reason
    if (lost.length > 0) {
      reason = `${what} ${lostWait(lost, look)}`
    } else {
      if (look) reason = `${what} waited, and ${CAME}`
      else if (ended) reason = `${what} is blocked with ${evidence}, which is finished or gone, so somebody has to settle it`
      else reason = id === null ? `${what} can be done${named ? ", its wait is over" : ""}` : `${what} is ${state}${named ? " and its wait is over" : ""}`
      if (stopped) reason += `: ${stopped.ref} ${stoppedBy(stopped.pull)}`
    }
    ready.push({ names, reason: reason + runs, begun: leftSince(blockers.map(({ pull }) => pull)) })
  }
  if (ready.length > 0) {
    // The card may have its place because of the step that was left longest, so the agent is told about that one too.
    const left = ready.reduce((one, other) => (other.begun < one.begun ? other : one))
    return { reason: [...new Set([ready[0].reason, left.reason]), ...claimed].join("; "), names: ready.flatMap(({ names }) => names), begun: left.begun }
  }
  dates.push(...rows.map(({ waits: named }) => dateAhead(named, known.now)).filter(Boolean))
  return { waits: [...waits, ...claimed].join("; "), at: Math.min(...dates) }
}

const labelsOf = (node) => node.labels.nodes.map(({ name }) => name)
/** What people wrote on it. What a bot says about it is nobody working on it. */
const saidByPeople = (node) => (node.comments?.nodes ?? []).filter(({ author }) => author?.__typename !== "Bot")
/** A pull request whose work is done and that only has to be fitted to main again. */
const onlyConflicts = (pull) => {
  const committed = pull?.commits.nodes[0]?.commit.committedDate
  return pull?.mergeable === "CONFLICTING" && setToMerge(pull) &&
    pull.reviewThreads.nodes.every(({ isResolved }) => isResolved) && ![...HOLDS, "on-hold"].some((label) => labelsOf(pull).includes(label)) &&
    !saidByPeople(pull).some(({ body, updatedAt }) => updatedAt > committed && /\blook again by\b/iu.test(body))
}
/** Sorts places in the line, the one nearest the front first. */
const nearest = (a, b) => a.group - b.group || a.place - b.place
/** The pull request an issue's agent gets. A required failure comes first, because these aren't offered separately. */
const stoppedOf = (pulls) => pulls.find((pull) => pull?.requiredFailure) ?? pulls.find(onlyConflicts) ?? pulls.find((pull) => pull && stoppedBy(pull)) ?? pulls[0]
// What a code fence shows is an example. `gh ouro-pr claim` doesn't count it either.
const unfenced = (text) => text.replace(/^ {0,3}(`{3,}|~{3,})[^]*?(?:^ {0,3}\1[`~]*[ \t]*\r?$|$(?![^]))/gmu, "")
const HURT = /^[ \t]*(?:[-*] )?\**hurt:\**[ \t]*(\d{4}-\d{2}-\d{2})\b(,? can['’]t be undone\b)?/gimu
/** Where an issue goes that says `Hurt: <day>, <who got what>`: what can't be undone first, then the newest day. Anybody can write on a public issue, so only the line of somebody who belongs to the repository counts. A day that hasn't come anywhere yet is a mistake, and would stay in front for good. */
function hurtOf(issue, now) {
  const said = [issue, ...issue.comments.nodes].filter(({ authorAssociation }) => ["OWNER", "MEMBER", "COLLABORATOR"].includes(authorAssociation))
  return said.flatMap(({ body }) => [...unfenced(body ?? "").matchAll(HURT)]).map(([, day, lost]) => ({ group: lost ? -2 : -1, place: -Date.parse(day) }))
    .filter(({ place }) => -place <= now + 14 * 3_600_000).sort(nearest)[0]
}
/** What an issue labelled `waiting` waits for. When it names nothing Desk can read, it stays. */
function issueWaits(issue) {
  if (!labelsOf(issue).includes("waiting")) return null
  const said = [issue, ...issue.comments.nodes]
  return readIssueWait(said.map(({ body }) => unfenced(body ?? "")), issue.repository.nameWithOwner, said.map(({ updatedAt }) => Date.parse(updatedAt)))
}

async function judgeIssue(issue, pulls, known) {
  const merged = pulls.find(justMerged)
  if (merged) return { waits: `${refOf(merged)} for it has just merged` }
  // Dispatch can see another stopped fix reserved by a card. Keep the selection, but check every fix for merges and waits.
  const selected = known.selectedPull && pulls.find((pull) => pull && refOf(pull) === known.selectedPull && stoppedBy(pull))
  if (known.selectedPull && !selected && pulls.some((pull) => pull && stoppedBy(pull))) return { waits: "the selected pull request no longer needs that work" }
  const stopped = selected ?? stoppedOf(pulls)
  if (!stopped?.requiredFailure) {
    const unsure = pulls.filter((pull) => pull === undefined || stoppedBy(pull) === undefined).map(unsureOf)
    if (unsure.length > 0) return { waits: `a pull request fixes it, and ${unsure.includes(UNREAD) ? UNREAD : UNDECIDED}` }
    // An automatic fix can finish the issue. A maintainer's decision mustn't hide work on another pull request.
    const moving = pulls.find((pull) => automatic(pull) && stoppedBy(pull) === null)
    if (moving) return { waits: `${refOf(moving)} fixes it and ${going(moving)}` }
    if (stopped && stoppedBy(stopped) === null) {
      const look = issueWaits(issue)
      if (!dateCame(look, known.now)) return { waits: `${refOf(stopped)} fixes it and ${going(stopped)}`, at: dateAhead(look, known.now) ?? Infinity }
    }
  }
  const hold = HOLDS.find((label) => labelsOf(issue).includes(label))
  if (!hold) return stopped ? { reason: `${refOf(stopped)} for it ${stoppedBy(stopped)}` } : { reason: "an open issue nobody has a card for", plain: true }
  const waits = hold === "waiting" ? issueWaits(issue) : null
  if (waits === null) return { waits: `it is labelled ${hold}` }
  const onlyTime = waits.every(({ ref }) => !ref)
  const names = (pull) => waits.some(({ ref }) => ref?.toLowerCase() === refOf(pull).toLowerCase() || known.refs.get(ref)?.head === pull.headRefOid)
  // Whoever wrote only a time had let the pull request merge by itself. A check that had failed by then may be why they wait, so only a later one counts.
  const said = issue.comments.nodes.findLast((comment) => JSON.stringify(issueWaits({ ...issue, body: null, comments: { nodes: [comment] } })) === JSON.stringify(waits))?.updatedAt
  // Once a pull request set to merge has a conflict or failed a required check, neither it nor the rest of its run is worth waiting for.
  const over = pulls.find((pull) => pull && (!selected || pull === selected) && setToMerge(pull) && (onlyTime || names(pull)) && (stoppedBy(pull) === "has a conflict" || pull.requiredFailure > (onlyTime ? Date.parse(said) : 0)))
  const left = await stillAhead(waits, { ...known, own: pulls.filter(Boolean).map(refOf) })
  if (left.length > 0 && !over) return { waits: `it waits for ${left.join(" and ")}`, at: dateAhead(waits, known.now) ?? Infinity }
  const look = dateCame(waits, known.now)
  const lost = lostMerges(waits, known)
  const pull = selected ?? over ?? stopped
  const reason = lost.length ? `it ${lostWait(lost, look)}` : look ? CAME : pull ? `${refOf(pull)} for it ${stoppedBy(pull)}` : "what it waited for has come"
  return { reason: reason + runNote(waits, known), ...(look && { look }) }
}

/** A pull request that comes without an issue. Labelled `waiting`, it waits like an issue, as long as Desk can read for what. */
async function judgePull(pull, known) {
  const stopped = stoppedBy(pull)
  if (!stopped) return { waits: stopped === undefined ? unsureOf(pull) : `it ${going(pull)}` }
  if (!issueWaits(pull)) return { reason: `our pull request ${stopped}` }
  // `blocked` holds only issues, so it mustn't keep a pull request whose wait is over.
  const judged = await judgeIssue({ ...pull, labels: { nodes: [{ name: "waiting" }] } }, [pull], known)
  return judged.waits ? judged : { ...judged, reason: judged.reason.replace(`${refOf(pull)} for it`, "our pull request") }
}

const fixes = (issue) => issue.closedByPullRequestsReferences.nodes.map(refOf)
const waitRefs = (issue) => (issueWaits(issue) ?? []).flatMap(({ ref }) => ref ?? [])
const fixing = (names, refs) => [...names].map((ref) => refs.get(ref)).filter((pull) => pull === undefined || pull?.state === "OPEN" || justMerged(pull))

/** Older comments can still link to work. Read only their text, without adding old claims or waits to the search. */
async function linkedBranches(issues, env, problems) {
  const linked = new Map()
  const pending = []
  const collect = (issue, { nodes, pageInfo }, first = []) => {
    if (pageInfo?.hasPreviousPage) pending.push({ issue, before: pageInfo.startCursor })
    const repo = issue.repository.nameWithOwner
    const texts = [...first, ...nodes.map(({ body }) => body)].map(unfenced)
    for (const link of branchesIn(repo, texts)) {
      const where = link.slice(0, link.indexOf("#"))
      if (where.toLowerCase() !== repo.toLowerCase()) continue
      let name
      try { name = decodeURIComponent(link.slice(where.length + 1).replace(/[.,;]+$/u, "")) } catch { continue }
      if (!name || /[\s\p{Cc}]/u.test(name) || Buffer.byteLength(name) > 255) continue
      const key = `${repo}#${name}`
      if (!linked.has(key)) linked.set(key, { repo, name, issues: new Set() })
      linked.get(key).issues.add(issue)
    }
  }
  for (const issue of issues) collect(issue, issue.comments, [issue.body ?? ""])
  for (let at = 0; at < pending.length;) {
    const some = pending.slice(at, at + 40)
    at += some.length
    const asked = some.map(({ issue, before }, index) => `a${index}:node(id:${JSON.stringify(issue.id)}){... on Issue{comments(last:100,before:${JSON.stringify(before)}){pageInfo{hasPreviousPage startCursor} nodes{body}}}}`)
    const { data } = await gh(["graphql", "-f", `query=query{${asked.join(" ")}}`], env, { partial: true }).catch((error) => {
      problems.push(error.message)
      return {}
    })
    some.forEach(({ issue, before }, index) => {
      const page = data?.[`a${index}`]?.comments
      if (!page?.nodes || (page.pageInfo.hasPreviousPage && page.pageInfo.startCursor === before)) {
        problems.push(`GitHub didn't return earlier comments on ${refOf(issue)}`)
        return
      }
      const nodes = page.nodes.filter((node) => typeof node?.body === "string")
      if (nodes.length !== page.nodes.length) problems.push(`GitHub didn't return all earlier comments on ${refOf(issue)}`)
      collect(issue, { nodes, pageInfo: page.pageInfo })
    })
  }
  return [...linked.values()]
}

/** Read each linked branch once per GitHub poll. The pull search misses other authors' work and doesn't run on machines without desks. */
async function savedBranches(issues, env, problems) {
  const saved = new Map()
  const all = await linkedBranches(issues, env, problems)
  for (let at = 0; at < all.length; at += 40) {
    const some = all.slice(at, at + 40)
    const asked = some.map(({ repo, name }, index) => {
      const [owner, project] = repo.split("/")
      const ref = JSON.stringify(`refs/heads/${name}`)
      return `a${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(project)}){ref(qualifiedName:${ref}){target{oid ... on Commit{committedDate}} associatedPullRequests(first:1,states:[OPEN]){totalCount}} defaultBranchRef{compare(headRef:${ref}){aheadBy}}}`
    })
    const { data, message, errors = data ? [] : [{ message }] } = await gh(["graphql", "-f", `query=query{${asked.join(" ")}}`], env, { partial: true })
    // A deleted branch makes compare report NOT_FOUND beside the other branches' answers.
    const failures = errors.filter(({ type }) => type !== "NOT_FOUND")
    for (const error of failures) problems.push(`GitHub couldn't compare saved branches: ${error.message}`)
    some.forEach(({ repo, name, issues }, index) => {
      const alias = `a${index}`
      if (failures.some(({ path }) => !path || path[0] === alias)) return
      const found = data?.[alias]
      if (found?.ref?.associatedPullRequests?.totalCount !== 0 || !(found.defaultBranchRef?.compare?.aheadBy > 0)) return
      for (const issue of issues) {
        if (!saved.has(issue)) saved.set(issue, [])
        saved.get(issue).push({ url: `https://github.com/${repo}/tree/${encodeURIComponent(name).replaceAll("%2F", "/")}`, oid: found.ref.target.oid, at: found.ref.target.committedDate })
      }
    })
  }
  // A second issue linking the same branch mustn't change the first one's progress record.
  for (const branches of saved.values()) branches.sort((a, b) => a.url.localeCompare(b.url))
  return saved
}

const savedNote = (branches) => branches ? `. Check the saved work on ${branches.map(({ url }) => url).join(" and ")} before starting from scratch` : ""

/** Judge one worker's work from what's published now, without using the queue's snapshot or counting our own claim. */
export async function judgeAgain({ desk, path: wanted, issue, search, prefix, worker, selectedPull, branch, env, undecidedSeconds, now = Date.now() }) {
  const attempt = (ask) => ask().catch(() => [])
  const refs = new Map()
  const times = { now, seconds: undecidedSeconds }
  if (issue) {
    const found = await readIssue(issue, env).catch(() => undefined)
    if (found === undefined) return { waits: UNREAD }
    if (!found || found.state !== "OPEN") return { waits: "it is closed or gone" }
    // A standalone pull request isn't an issue. Keep the reason the search found for it, unless somebody has since written what it waits for.
    if (found.__typename === "PullRequest") {
      await readInto(refs, [issue, ...waitRefs(found)], env, attempt, times)
      const pull = refs.get(issue)
      const judged = pull && stoppedBy(pull) && await judgePull(pull, { refs, now, env, branch })
      return judged?.waits ? judged : null
    }
    // GitHub omits fixes linked only by the worker's branch or a cloud agent's prompt.
    if (search) {
      const problems = []
      const queries = [`head:${branch}`, `in:body "${found.url}"`]
      const lists = await Promise.all(queries.map((query) => searched(PULLS, `${search} is:pr is:open author:@me ${query}`, env, problems))).catch(() => null)
      if (!lists || problems.length) return { waits: UNREAD }
      for (const pull of lists.flat()) if (pull.headRefName === branch || cloudFor(issue, pull)) refs.set(refOf(pull), pull)
    }
    const names = new Set([...fixes(found), ...refs.keys()])
    const targets = new Set([...names, ...waitRefs(found)])
    if (selectedPull) targets.add(selectedPull)
    await readInto(refs, [...targets].filter((ref) => !refs.has(ref)), env, attempt, times)
    if (selectedPull && !names.has(selectedPull)) {
      const pull = refs.get(selectedPull)
      if (pull === undefined) return { waits: UNREAD }
      if (cloudFor(issue, pull) || pull?.headRefName === branch) names.add(selectedPull)
    }
    const own = fixing(names, refs)
    const cloud = own.filter((pull) => cloudFor(issue, pull))
    if (cloud.length) {
      const claims = prefix ? await readClaims([issue, ...cloud.map(refOf)], prefix, env, { worker }).catch(() => null) : []
      if (!claims) return { waits: UNREAD }
      const hold = activity(withSaid(claims, [found, ...cloud]), now, new Map([[issue, endedWorker(env, issue)]])).cloudBusy(issue, cloud)
      if (hold) return hold
    }
    const judged = await judgeIssue(found, own, { refs, now, env, branch, selectedPull })
    if (judged.waits) return judged
    const problems = []
    const saved = await savedBranches([found], env, problems).catch(() => null)
    if (!saved || problems.length) return { waits: UNREAD }
    return saved.has(found) ? { ...judged, saved: savedNote(saved.get(found)) } : judged
  }
  const { cards } = await desk.withCards((root) => rankedCards(root, { env, now }))
  const card = cards.find((one) => one.path === wanted)
  if (!card) return { waits: "it is finished or gone" }
  await readInto(refs, [...new Set(cardRefs(card))], env, attempt, times)
  const claims = await readCardClaims(heldBy(card, { refs, now, branch }), prefix, env, attempt)
  return judgeCard(card, { refs, claims, now, env, branch })
}

/** The issues a GitHub cloud agent was started on. Its draft names them in the prompt it quotes, and GitHub links none of them. */
const startedOn = ({ headRefName, body }) => (headRefName?.startsWith("copilot/") ? [...(/^> This is for (.*)$/mu.exec(body)?.[1] ?? "").matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/gu)].map(([, nameWithOwner, number]) => ({ number: Number(number), repository: { nameWithOwner } })) : [])
/** GitHub may omit the issue a worker's branch or a cloud agent's prompt identifies. */
function linkWorkerPulls(issues, pulls) {
  const open = new Map(issues.map((issue) => [refOf(issue), issue]))
  const branches = new Map(issues.map((issue) => [cardName(refOf(issue)), issue]))
  for (const pull of pulls) {
    const branch = branches.get(pull.headRefName)
    const names = branch ? [{ number: branch.number, repository: branch.repository }] : startedOn(pull)
    for (const named of names) {
      const issue = open.get(refOf(named))
      if (!issue) continue
      if (!fixes(issue).includes(refOf(pull))) issue.closedByPullRequestsReferences.nodes.push({ number: pull.number, repository: pull.repository })
      if (!pull.closingIssuesReferences.nodes.some((one) => refOf(one) === refOf(named))) pull.closingIssuesReferences.nodes.push({ ...named, state: "OPEN" })
    }
  }
}
const cloudFor = (id, pull) => pull && startedOn(pull).some((named) => refOf(named) === id)

function latestClaim(claim, node) {
  const nodes = node?.comments?.nodes ?? []
  const at = nodes.findLastIndex(({ body, viewerDidAuthor }) => viewerDidAuthor && /^\s*<!-- ouro-claim(-release)?: \S+ -->\s*$/mu.test(unfenced(body)))
  const said = nodes[at]
  if (!said || Date.parse(claim?.committedDate) > Date.parse(said.updatedAt)) return claim
  const message = unfenced(said.body)
  return { committedDate: said.updatedAt, message, before: message.includes("<!-- ouro-claim-release:") ? latestClaim(claim, { comments: { nodes: nodes.slice(0, at) } }) : undefined }
}
/** `claims` and those our account wrote as comments on `nodes`, the later of the two for each. Anybody can write a comment, so others' don't count. */
function withSaid(claims, nodes) {
  const all = new Map(claims)
  for (const node of nodes) {
    if (!node?.comments) continue
    const id = refOf(node)
    const claim = latestClaim(all.get(id), node)
    if (claim) all.set(id, claim)
  }
  return all
}
/** When a claim that waits is looked at again, or nothing when it doesn't wait. */
const claimWaits = (message) => (/^(?:blocked(?: by)?|blocker|waiting (?:on|for))(?:[:. ]|$)/imu.test(message) ? [...message.matchAll(/^ {0,3}Look again by:[ \t]*(\d{4}-\d\d-\d\dT\d\d:\d\dZ)\s*$/gmu)].map(([, time]) => time) : [])
/** When a claim lapses. One that says it waits until a time is kept for two hours after that, as `gh ouro-pr claim` counts it. */
const lapses = ({ committedDate, message }) => Math.max(...[committedDate, ...claimWaits(message)].map((time) => Date.parse(time) || 0)) + BUSY_MS
/** Why the claim on `ref` stays as it is though the agent of `worker` ended, in words, or null. */
export async function claimKept(ref, { prefix, worker, env }) {
  const claim = (await readCardClaims([ref], prefix, env, (ask) => ask())).get(ref)
  if (claimHolder(claim) !== worker) return "GitHub doesn't show it as this worker's claim"
  return claimWaits(claim.message).length > 0 ? "it says what it waits for" : null
}

function activity(claims, now, ended) {
  // A takeover names the worker before it too, so only the marker says whose a claim is.
  const ours = (claim, id) => new RegExp(`ouro-claim(-release)?: \\S*${cardName(id)}`, "u").test(claim) || ["", "-release"].some((how) => `${claim}`.includes(`ouro-claim${how}: ${ended.get(id)} `))
  // Its last push or comment.
  const touched = (node) => Math.max(...[sinceOf(node), node.commits?.nodes[0]?.commit.committedDate, ...saidByPeople(node).map(({ updatedAt }) => updatedAt)].filter(Boolean).map(Date.parse))
  // Others share our GitHub account, so what changed lately may be somebody's work now. When its last claim is a seat's worker, the seat tells.
  const busy = (node) => {
    const at = touched(node) + BUSY_MS
    return at > now && !ours(claims.get(refOf(node))?.message, refOf(node)) && { waits: `somebody changed it less than two hours ago, so it's looked at again at ${iso(at)}`, at }
  }
  // A cloud agent claims nothing, so its last push is all that says it's still at work. A push within two hours of our worker's own claim is that worker's, unless it came after the claim was given back, and the seat tells about it.
  const pushedByOurs = (id, pull) => {
    const last = claims.get(id)
    const released = last?.message.includes("ouro-claim-release:")
    const { committedDate, message = "" } = (released ? last.before ?? last.parents?.nodes[0] : last) ?? {}
    if (released && touched(pull) > Date.parse(last.committedDate)) return false
    const sinceClaim = touched(pull) - Date.parse(committedDate)
    return message.includes("ouro-claim:") && ours(message, id) && sinceClaim >= 0 && sinceClaim < BUSY_MS
  }
  const cloudBusy = (id, cloud) => cloud.filter((pull) => !pushedByOurs(id, pull)).map(busy).find(Boolean)
  return { ours, touched, busy, cloudBusy }
}

/** What GitHub said last, for `lookAt` to keep between looks. */
export const notRead = () => ({ at: 0, listed: false, issues: [], pulls: [], refs: new Map(), claims: new Map(), cardClaims: new Map(), saved: new Map(), problems: [], had: new Map() })

/**
 * Who has a seat now (`seats`), and whose worker was cut off halfway (`left`): one that ends by itself takes its seat away.
 * `github.had` keeps until when another machine's agent had each seat, Infinity while it has it.
 */
export function seatsNow({ desks, config, env, github }) {
  const seats = new Map()
  const left = new Map()
  for (const { git } of desks) for (const [ref, seat] of readSeats({ git, host: config.host, env, staleMs: config.staleSeconds * 1000 })) (seat.live ? seats : left).set(ref, seat)
  for (const [ref, until] of github.had) if (until === Infinity && !seats.has(ref)) github.had.set(ref, Date.now())
  for (const [ref, { at, live, record }] of [...left, ...seats]) if (record && record.host !== config.host) github.had.set(ref, live ? Infinity : at)
  return { seats, left }
}

/** Whether another machine's agent has `id`, or had that issue or pull request after GitHub was read, so what it did there isn't known yet. */
export const hadElsewhere = (id, { had, at }) => {
  const until = had.get(`refs/seats/${hashOf(id)}`)
  return until === Infinity || (id.includes("#") && until > at)
}

/** Whether there is anything to read on GitHub: a search, or something a card names. */
export const asksGitHub = (config, { refs, cardClaims }) => Boolean(config.issues) || refs.size > 0 || cardClaims.size > 0

/**
 * One look. `memory` is what `work serve` remembers of each id: how often it failed, when it may go again, when its worker last ended.
 * `judge(prints, sure)` may still change it, before the waits are read from it; `sure` says everything could be read.
 * `github` keeps what GitHub said; its searches are only asked again with `read`, because they are what a look costs.
 * Returns `{ ready, ideas, turns, waiting, problems, prints, at }`: `ideas` are the ids with the label of `config.turn` in the order of their turns, `turns` has the asks that take turns, and whether the pull request of each had stopped, `prints` say what each id looked like, to tell whether a worker changed anything, and
 * `at` is the next time a date can change the answer.
 */
export async function lookAt({ config, env, memory, judge = () => {}, github = notRead(), read = true, now = Date.now() }) {
  const cards = []
  const desks = config.desks.map((desk) => openDesk(desk, env))
  const stopped = stopOf(desks)
  for (const [index, desk] of config.desks.entries()) {
    const { withCards, changedAt } = desks[index]
    const found = await withCards((root) => rankedCards(root, { env, now }))
    cards.push(...found.cards.map((card) => ({ ...card, id: `${desk.name}/${card.path}`, changed: () => changedAt(card.path) })))
  }
  const { seats, left } = seatsNow({ desks, config, env, github })
  // The time after the seats were read, so that what they showed is from before it.
  if (read) Object.assign(github, { ...notRead(), had: github.had, at: Date.now() })
  const attempt = async (ask) => { try { return await ask() } catch (error) { if (!github.problems.includes(error.message)) github.problems.push(error.message); return [] } }
  if (read && config.issues) {
    // Both or neither: with one of them missing, an issue and its pull request could each get an agent.
    await attempt(async () => {
      [github.issues, github.pulls] = await Promise.all([readIssues(config.issues, env, github.problems), config.desks.length > 0 ? searched(PULLS, `${config.issues} is:pr is:open author:@me`, env, github.problems) : []])
      github.listed = true
    })
    linkWorkerPulls(github.issues, github.pulls)
    for (const pull of github.pulls) github.refs.set(refOf(pull), pull)
    await attempt(async () => { github.saved = await savedBranches(github.issues, env, github.problems) })
  }
  const { issues, refs, problems } = github
  const searchedPulls = new Map(github.pulls.map((pull) => [refOf(pull).toLowerCase(), pull]))
  const issueFixes = new Set(issues.flatMap(fixes).map((ref) => ref.toLowerCase()))
  const reviews = cards.flatMap(reviewsOf)
  // A paused card isn't judged. Its other review can still distinguish a stacked prerequisite from a wait for its own review.
  const stacked = reviews.filter(({ names, waits }) => names.length > 1 && waits?.some(({ ref }) => {
    const id = ref?.toLowerCase()
    return (searchedPulls.has(id) || issueFixes.has(id)) && names.some((name) => name.toLowerCase() === id)
  }))
  // What cards name is read as soon as a card names it, and again with the rest.
  const unread = [...new Set([...cards.filter((card) => WORKED.includes(card.status)).flatMap(cardRefs), ...stacked.flatMap(({ names }) => names), ...issues.flatMap((issue) => [...fixes(issue), ...waitRefs(issue)]), ...github.pulls.flatMap(waitRefs)])].filter((ref) => !refs.has(ref))
  await readInto(refs, unread, env, attempt, { now, seconds: config.undecidedSeconds })
  // Either end of a closing link may be beyond its first page. A wait for the fix frees its issue whichever end listed it.
  const linkedPulls = new Map(searchedPulls)
  for (const issue of issues) for (const ref of fixes(issue)) {
    const pull = refs.get(ref)
    if (pull) linkedPulls.set(ref.toLowerCase(), pull)
    if (pull?.state === "OPEN" && !pull.closingIssuesReferences.nodes.some((node) => refOf(node) === refOf(issue))) {
      pull.closingIssuesReferences.nodes.push({ number: issue.number, repository: issue.repository, state: "OPEN" })
    }
  }
  const held = (card) => heldBy(card, { refs, now, branch: cardName(card.id), linkedPulls })
  // One can be merged or closed while GitHub is asked about it again.
  const pulls = github.pulls.filter(({ state }) => state === "OPEN")

  // An issue's cached Git ref alone doesn't tell us whether somebody claimed it in a comment.
  const older = pulls.filter((pull) => pull.comments?.pageInfo?.hasPreviousPage && !latestClaim(null, pull)).map(refOf)
  const cardClaims = await readCardClaims([...cards.filter((card) => WORKED.includes(card.status)).flatMap(held), ...older], config.claims, env, attempt, github.cardClaims)
  const judged = new Map(await Promise.all(cards.map(async (card) => [card, card.text === null ? { waits: "its task.md can't be read" } : await judgeCard(card, { refs, claims: cardClaims, now, env, branch: cardName(card.id) })])))
  // What keeps a main red stops everybody, so it goes first. Then what is hurting somebody now.
  const urgent = new Map(issues.flatMap((issue) => {
    const place = labelsOf(issue).includes("fixes-main") ? { group: -3 } : hurtOf(issue, now)
    return place ? [[refOf(issue).toLowerCase(), place]] : []
  }))
  /** The place of the most urgent of these issues, if one is. Red mains go by `at`. */
  const urgentOf = (names, at) => names.flatMap((name) => urgent.get(name.toLowerCase()) ?? []).map((place) => ({ place: -at, ...place })).sort(nearest)[0]
  // An issue can be an ask too, and the card that has it then stands in its place. So does one that has an issue labelled `priority`.
  const wanted = new Map(issues.flatMap((issue) => {
    const place = labelsOf(issue).includes("asked-for") ? { group: 0, place: -Date.parse(sinceOf(issue)) } : labelsOf(issue).includes("priority") ? { group: 2, place: 0, created: sinceOf(issue) } : null
    return place ? [[refOf(issue).toLowerCase(), place]] : []
  }))
  // Of several with `priority`, the newest counts, because those go newest first.
  const orWanted = (usual, names) => [usual, ...names.flatMap((name) => wanted.get(name.toLowerCase()) ?? [])].sort((a, b) => nearest(a, b) || Date.parse(b.created) - Date.parse(a.created))[0]
  const urgentFirst = (usual, names, at) => [usual, urgentOf(names, at)].filter(Boolean).sort(nearest)[0]
  const withIssues = (pull) => (pull ? [refOf(pull), ...pull.closingIssuesReferences.nodes.map(refOf)] : [])
  // An issue lists at most five of its pull requests, so the others are found by the issues they name.
  const ownPulls = new Map(issues.map((issue) => {
    const id = refOf(issue)
    const branch = cardName(id)
    return [issue, [...new Set([...fixing(fixes(issue), refs), ...github.pulls.filter((pull) => (pull.state === "OPEN" || justMerged(pull)) && (pull.headRefName === branch || withIssues(pull).includes(id)))])]]
  }))
  const holders = new Map()
  for (const card of cards) for (const ref of new Set(held(card).map((name) => name.toLowerCase()))) holders.set(ref, [...(holders.get(ref) ?? []), card])
  // A card has the pull requests on its own branch and those it has in review. One it only mentions is offered itself.
  const reviewed = new Map(cards.map((card) => [card, reviewPulls(reviewsOf(card), refs)]))
  const hasPull = (card, pull) => cardName(card.id) === pull.headRefName || reviewed.get(card).has(refOf(pull).toLowerCase())
  // An issue and its pull requests are one piece of work, so what one of them waits for holds up the others too.
  const pieces = new Map()
  for (const [issue, own] of ownPulls) {
    // One that has just merged holds nothing up any more.
    const open = own.filter((pull) => pull?.state === "OPEN")
    pieces.set(refOf(issue).toLowerCase(), [issue, ...open])
    for (const pull of open) {
      const ref = refOf(pull).toLowerCase()
      pieces.set(ref, [...(pieces.get(ref) ?? [pull]), issue])
    }
  }
  for (const pull of refs.values()) if (pull?.__typename === "PullRequest" && pull.state === "OPEN" && !pieces.has(refOf(pull).toLowerCase())) pieces.set(refOf(pull).toLowerCase(), [pull])
  // What a card needs or waits for takes its place, unless its own is nearer the front, and so does what that waits for in turn. Only what somebody asked for, or what is urgent, gives its place to issues and pull requests.
  const placeOfCard = new Map()
  const places = new Map()
  const neededBy = (card, dep) => cards.find(({ id }) => id === path.posix.join(card.id, "../..", dep))
  const nearer = (known, key, place) => !known.has(key) || nearest(place, known.get(key)) < 0
  const first = new Map([...judged].flatMap(([card, { names = [] }]) => [urgentOf(names, card.asked_at ?? 0)].filter(Boolean).map((place) => [card, place])))
  // The cards and refs that wait for each, with the nearest place each of them gave it.
  const askers = new Map()
  const note = (what, place, by) => {
    if (!by) return
    const known = askers.get(what) ?? new Map()
    askers.set(what, known)
    if (nearer(known, by, place)) known.set(by, place)
  }
  const give = (card, place, by) => {
    note(card, place, by)
    if (!nearer(placeOfCard, card, place)) return
    placeOfCard.set(card, place)
    if (card.status === "paused") return
    for (const dep of card.needs) give(neededBy(card, dep), place, card)
    handWaits(card, place)
  }
  const waitedFor = (card) => rowsOf(card).flatMap(({ waits }) => waits ?? []).flatMap(({ ref }) => (ref ? [ref.toLowerCase()] : []))
  // What a step about something urgent waits for is as urgent, and what the card's other steps wait for isn't.
  const handWaits = (card, usual) => {
    for (const { names, waits } of rowsOf(card)) {
      const { group, place } = urgentFirst(usual, WORKED.includes(card.status) ? names : [], card.asked_at ?? 0)
      if (group <= 0) for (const { ref } of waits ?? []) if (ref) hand(ref, { group, place }, card)
    }
  }
  const hand = (name, place, by) => {
    const ref = name.toLowerCase()
    note(ref, place, by)
    if (!nearer(places, ref, place)) return
    places.set(ref, place)
    const piece = pieces.get(ref) ?? []
    for (const next of piece.flatMap(waitRefs)) hand(next, place, ref)
    // A stopped pull request that a card has isn't offered by itself, nor through an issue it fixes, so the card takes the place.
    // A card that only has the issue takes it too, unless that issue isn't waiting, because then it's offered itself.
    const offered = piece[0]?.__typename !== "PullRequest" && !piece.slice(0, 1).flatMap(labelsOf).includes("waiting")
    for (const pull of piece.filter((node) => node.__typename === "PullRequest" && stoppedBy(node))) {
      const fixed = offered ? [] : [...piece.filter((node) => node.__typename !== "PullRequest"), ...pull.closingIssuesReferences.nodes.filter(({ state }) => state === "OPEN")].map(refOf)
      const having = [...fixed.flatMap((name) => holders.get(name.toLowerCase()) ?? []), ...cards.filter((card) => hasPull(card, pull))]
      // A card about something as urgent has that place already, and doesn't give it to all it needs.
      for (const card of having) if (card.status !== "paused" && !(place.group < 0 && first.has(card) && nearest(first.get(card), place) <= 0)) give(card, place, ref)
    }
  }
  for (const [card, { names = [] }] of judged) {
    const place = -(card.asked_at ?? 0)
    give(card, orWanted({ group: card.asked_at === null ? 6 : 0, place }, held(card)))
    // A step about something urgent puts first what holds that step up, which isn't all the card needs.
    const rows = WORKED.includes(card.status) ? rowsOf(card) : []
    for (const { names: about, cards: deps } of [{ names, cards: card.waits_on }, ...rows]) {
      const near = urgentOf(about, card.asked_at ?? 0)
      for (const dep of near ? deps : []) give(neededBy(card, dep), near, card)
    }
  }
  for (const [ref, place] of wanted) {
    if (place.group > 0) continue
    const having = holders.get(ref) ?? []
    const active = having.filter(({ status }) => status !== "paused")
    if (having.length > 0 && active.length === 0) continue
    for (const card of active) note(ref, place, card)
    for (const next of pieces.get(ref).flatMap(waitRefs)) hand(next, place, ref)
  }
  // When something urgent waits for an issue that a card can go on with now, that card goes there and keeps the issue, so that it gets one agent.
  const inHand = new Set()
  // What a step could go on with now while its card as a whole can't.
  const leftOver = new Set()
  for (const [card, { names = [], waits }] of judged) {
    if (waits) for (const name of names) leftOver.add(name.toLowerCase())
    const its = waits ? [] : names.map((name) => name.toLowerCase())
    for (const ref of its) inHand.add(ref)
    const near = its.flatMap((ref) => places.get(ref) ?? []).filter(({ group }) => group < 0)
    placeOfCard.set(card, [urgentFirst(placeOfCard.get(card), names, card.asked_at ?? 0), ...near].sort(nearest)[0])
  }
  const handed = new Map(places)
  for (const ref of inHand) if (places.get(ref)?.group < 0) places.delete(ref)
  const placeOf = (ref, group) => places.get(ref.toLowerCase()) ?? { group }
  const taken = (node) => holders.has(refOf(node).toLowerCase())
  const onCard = (pull) => pull?.state === "OPEN" && cards.some((card) => hasPull(card, pull))
  // Our stopped pull requests can also be offered through an issue they fix. Leave that route to the same card.
  const covered = new Set([...refs.values()].filter((pull) => pull?.__typename === "PullRequest" && (pull.viewerDidAuthor || searchedPulls.has(refOf(pull).toLowerCase())) && onCard(pull) && stoppedBy(pull)).map(refOf))
  const branches = new Set(issues.map((issue) => cardName(refOf(issue))))
  /** The cards that gave `ref` its place, through however many others. */
  const askedBy = (ref) => {
    const found = new Set([ref])
    for (const one of found) for (const [by, place] of askers.get(one) ?? []) if (nearest(place, handed.get(ref)) <= 0) found.add(by)
    return found
  }
  // An issue that something asked for waits for is free though another card mentions it, but not when a card that waits for it has it. One that waits for it only through others keeps it while it can start, or each would wait for the other.
  const free = (node) => {
    const ref = refOf(node).toLowerCase()
    if (!taken(node)) return true
    if (!places.has(ref)) return false
    const askedFor = askedBy(ref)
    return !holders.get(ref).some((card) => askedFor.has(card) && (!judged.get(card).waits || waitedFor(card).includes(ref)))
  }
  const unasked = config.claims ? [...new Set([...issues.filter(free).flatMap((issue) => [refOf(issue), ...ownPulls.get(issue).flatMap(withIssues)]), ...pulls.filter((pull) => !onCard(pull)).flatMap(withIssues)])].filter((ref) => !github.claims.has(ref)) : []
  for (const [ref, claim] of await attempt(() => readClaims(unasked, config.claims, env))) github.claims.set(ref, claim)
  const claims = withSaid(github.claims, [...issues, ...refs.values()])
  // A newly published card can reveal a fresher claim, or one a page of later comments hid from the search.
  for (const [ref, claim] of cardClaims) {
    if (!claim) continue
    const node = searchedPulls.get(ref.toLowerCase())
    if (!node) continue
    const id = refOf(node)
    if (!claims.get(id) || Date.parse(claim.committedDate) > Date.parse(claims.get(id).committedDate)) claims.set(id, claim)
  }
  const over = new Map(config.desks.length === 0 && config.takeOver ? issues.map((issue) => [refOf(issue), endedWorker(env, refOf(issue))]) : [])
  const { ours, touched, busy, cloudBusy } = activity(claims, now, over)
  const changed = (node, its = []) => () => Math.max(...[node, ...its].map(touched), Date.parse(claims.get(refOf(node))?.committedDate ?? sinceOf(node)))
  // A claim on an issue holds its pull request too, and the other way round.
  const claimed = (id, refs) => refs.map((ref) => {
    const claim = claims.get(ref)
    const at = claim?.message.includes("ouro-claim:") && !ours(claim.message, id) ? lapses(claim) : 0
    return at > now && { waits: `somebody has claimed ${ref === id ? "it" : ref}, so it's looked at again at ${iso(at)}`, at }
  }).find(Boolean)
  const items = [
    ...cards.map((card) => ({ id: card.id, title: card.title ?? card.slug, ...placeOfCard.get(card), changed: card.changed, asks: asksOf(card.asked), print: JSON.stringify([card.status, card.rows, card.next, card.asked]), ...judged.get(card) })),
    ...await Promise.all(issues.map(async (issue) => {
      const id = refOf(issue)
      const linked = ownPulls.get(issue)
      const own = linked.filter((pull) => !pull || !covered.has(refOf(pull)))
      const labels = labelsOf(issue)
      // A bot that says "still failing" every hour hasn't changed the work, and must not wipe out the wait after a try that got no further.
      const said = saidByPeople(issue).map(({ body }) => body).filter((body) => !body.includes("ouro-claim"))
      const somebody = free(issue) && (claimed(id, [id, ...linked.flatMap(withIssues)]) || (issue.assignees.totalCount > 0 && busy(issue)) || cloudBusy(id, linked.filter((pull) => cloudFor(id, pull))))
      const withCard = own.length === 0 && linked.length > 0 && { waits: `a card has ${refOf(linked[0])} for it` }
      const judged = (!free(issue) && { waits: `the card ${holders.get(id.toLowerCase()).at(-1).id} has it` }) || withCard || somebody || await judgeIssue(issue, own, { refs, now, env, branch: cardName(id) })
      // A look is quick. Without a label nobody has sorted it yet, and it may be a bug.
      const usual = placeOf(id, judged.look ? 1 : labels.includes("priority") ? 2 : onlyConflicts(stoppedOf(own)) ? 3 : labels.length === 0 || labels.includes("bug") ? 4 : 5)
      // One a card has goes where a wait puts it, so that the card's own agent isn't overtaken, and the step about it keeps its wait. It's urgent by itself only when nothing but the rest of its card is in the way.
      const byItself = !taken(issue) || (leftOver.has(id.toLowerCase()) && !inHand.has(id.toLowerCase()))
      const place = urgentFirst(orWanted(usual, [id]), byItself ? [id] : [], Date.parse(sinceOf(issue)))
      const saved = github.saved.get(issue)
      const print = JSON.stringify([labels, issue.body, said, own.map((pull) => pull && [refOf(pull), pull.headRefOid]), ...(saved ?? [])])
      return { id, title: issue.title, ...place, changed: changed(issue, own.filter(Boolean)), created: sinceOf(issue), print, fixedBy: own.filter(Boolean).map(refOf), standsFor: Boolean(somebody) || !judged.waits, saved, begun: leftSince(own), idea: labels.includes(config.turn?.label), ...judged }
    })),
    ...await Promise.all(pulls.filter((pull) => !onCard(pull) && !branches.has(pull.headRefName) && !issueFixes.has(refOf(pull).toLowerCase()) && !pull.closingIssuesReferences.nodes.some((issue) => issue.state === "OPEN" && (taken(issue) || issues.some((one) => refOf(one) === refOf(issue))))).map(async (pull) => {
      const stopped = stoppedBy(pull)
      const judged = await judgePull(pull, { refs, now, env, branch: cardName(refOf(pull)) })
      return { id: refOf(pull), title: pull.title, ...placeOf(refOf(pull), onlyConflicts(pull) ? 3 : 5), changed: changed(pull), created: pull.createdAt, begun: leftSince([pull]), print: JSON.stringify([pull.headRefOid, stopped?.replace(`, and ${UNDECIDED}`, ""), ...(issueWaits(pull) ?? [])]), ...((judged.reason && (claimed(refOf(pull), withIssues(pull)) || busy(pull))) || judged) }
    })),
  ]
  // A stopped pull request that fixes issues is offered as those issues. The oldest that can be done takes its place, and only that one, so that one agent goes to it. When somebody has that one, they have the pull request.
  const given = new Set()
  for (const item of items.toReversed()) {
    if (!item.standsFor) continue
    const awaited = item.fixedBy.map((ref) => ref.toLowerCase()).filter((ref) => places.has(ref) && !given.has(ref))
    for (const ref of awaited) given.add(ref)
    const [{ group, place }] = [item, ...awaited.map((ref) => places.get(ref))].sort(nearest)
    Object.assign(item, { group, place })
  }
  const prints = new Map(items.map(({ id, print }) => [id, hashOf(print)]))
  judge(prints, (github.at > 0 || !config.issues) && problems.length === 0)
  const ready = []
  const waiting = []
  let at = Infinity
  for (const { id, title, group, place = 0, changed, created = "", reason, waits, saved, begun = Infinity, idea = false, asks = [], at: date = Infinity } of items) {
    const ref = `refs/seats/${hashOf(id)}`
    const seat = seats.get(ref)
    // Work whose agent was cut off goes on at once, but when that happened before, too, something about it may be why.
    // One that was asked for something else says nothing about this.
    const cut = left.has(ref) && sameWork(left.get(ref).record, asks)
    const cuts = cut ? left.get(ref).record?.cuts ?? 0 : 0
    const again = cuts > 0 ? left.get(ref).at + waitMs(config, cuts) : 0
    // There was nothing to do, but it reads differently now.
    if (memory[id]?.idle && memory[id].idle !== prints.get(id)) memory[id] = { ...memory[id], idle: undefined, until: 0, unread: undefined }
    const { fails = 0, same = 0, look, until = 0, unread = 0 } = memory[id] ?? {}
    const why = stopped ?? waits ?? (seat ? `an agent on ${seat.record.host} has had it since ${seat.record.startedAt}` : hadElsewhere(id, github) ? "another machine's agent has had it since GitHub was last read" : look ? "its agent has just ended, and work serve hasn't looked at it since" : until > now || (unread > github.at && asksGitHub(config, github)) ? `retry at ${iso(until)}: ${fails > 0 ? `${fails} ${fails === 1 ? "try" : "tries"} got no further` : "a moment ago there was nothing to do"}` : again > now ? `retry at ${iso(again)}: its agent was cut off ${cuts + 1} times in a row` : null)
    at = Math.min(at, date, seat ? seat.at + config.staleSeconds * 1000 : Infinity, until > now ? until : Infinity, again > now ? again : Infinity)
    if (why) {
      waiting.push({ id, title, reason: why })
      continue
    }
    const resume = cuts === 0 && same === 0 && (cut || Boolean(saved))
    // When work that people asked for was last left: by its last commit, or by when its last agent ended, which may have pushed nothing.
    const branches = (saved ?? []).map((branch) => Date.parse(branch.at) || 0)
    const since = group !== 0 || (resume && cut) ? 0 : Math.max(Math.min(begun, ...branches), memory[id]?.ended ?? 0, cut ? left.get(ref).at : 0)
    ready.push({ id, title, reason: reason + savedNote(saved) + (same >= 2 ? `. The last ${same} tries got no further` : ""), group, place, changed, created, resume, stopped: group === 0 && begun < Infinity, since, idea })
  }
  // Work whose last worker got no further lets the others go first.
  const ended = ({ id }) => (memory[id]?.same > 0 ? memory[id].ended : 0)
  // Asks of the same date take turns. What other machines' agents did shows in what they published.
  const turns = new Map(ready.filter((item) => item.group <= 0 && ready.some((other) => other !== item && nearest(other, item) === 0)).map((item) => [item, Math.max(memory[item.id]?.ended ?? 0, item.changed())]))
  const turn = (item) => turns.get(item) ?? 0
  ready.sort((a, b) => a.group - b.group || b.resume - a.resume || ended(a) - ended(b) || (a.resume && a.since - b.since) || a.place - b.place || turn(a) - turn(b) || b.created.localeCompare(a.created))
  // Among the asks, what stopped and everything else take turns, so neither can keep the other waiting, however much of it comes.
  const line = ready.filter(({ group, resume }) => group === 0 && !resume)
  const stuck = line.filter((item) => item.stopped).sort((a, b) => a.since - b.since)
  const pair = [stuck, line.filter((item) => !item.stopped)]
  ready.splice(ready.indexOf(line[0]), line.length, ...line.flatMap((_, index) => pair.flatMap((items) => items[index] ?? [])))
  // One that was refused or whose last worker got no further had its turn, so it goes behind those that were there by then, but not behind newer ones.
  const inLine = ({ id, created }) => Math.max(memory[id]?.until ?? 0, Date.parse(created))
  const ideas = ready.filter(({ idea }) => idea).sort((a, b) => inLine(a) - inLine(b)).map(({ id }) => id)
  return { ready: ready.map(({ id, title, reason }) => ({ id, title, reason })), ideas, turns: new Map(line.map(({ id, stopped }) => [id, stopped])), waiting, problems, at, prints }
}

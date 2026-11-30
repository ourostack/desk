// A save that went out as a publication pull request is not on the desk's main until that PR merges. This module keeps the
// record of those PRs (in the desk's sync status, so every session on the desk and `drains status` read the same one), says
// loudly which of them has been waiting past ten minutes, and settles them: a PR whose changes are already on main is closed
// as superseded with the evidence, a PR that conflicts with main is rebuilt on the newest main and published again (append-only
// logs and cards merge), a conflict in the content itself stays open and is named with its files, and every open desk/publish/*
// PR of the repository that conflicts is found and settled even when this machine never recorded it.

import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

import { deliveryPaths, removeWorktree, replay, runner, upstreamOf } from "./deliver.js"
import { resolveDeskStateDir } from "./last-start.js"
import { MAX_PR_COMMITS, publicationPolicy, publicationRecovery, publishPullRequest, repository } from "./pr-publication.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { ghEnvFor } from "./remote-identity.js"
import { readSyncStatus, updateSyncStatus } from "./sync-worker.js"

const STUCK_AFTER_MS = 10 * 60 * 1000
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u
const KEY = "unmerged_saves"
const NETWORK_TIMEOUT_MS = 60_000

const entries = (record) => (Array.isArray(record?.[KEY]) ? record[KEY].filter((save) => typeof save?.url === "string" && typeof save.since === "string") : [])

/** The registry callers hand to `publishPullRequest` for the desk at `root`. */
export function savesFor({ root, env, now }) {
  return { record: (receipt) => recordUnmerged({ root, env, receipt, at: now() }), clear: (receipt) => clearUnmerged({ root, env, url: receipt.url }) }
}

/** Notes a publication PR as waiting to merge; the first time it was noted stays its start. Never throws. */
function recordUnmerged({ root, env, receipt, at }) {
  try {
    updateSyncStatus(root, env, (current) => {
      const list = entries(current)
      if (list.some((save) => save.url === receipt.url)) return {}
      return { [KEY]: [...list, { url: receipt.url, head: receipt.head, branch: receipt.branch, base: receipt.base, since: new Date(at).toISOString() }] }
    })
  } catch {
    // The record only makes a waiting save louder; losing it never fails the save.
  }
}

/** Forgets a PR that merged or was closed. Never throws. */
function clearUnmerged({ root, env, url }) {
  try {
    updateSyncStatus(root, env, (current) => ({ [KEY]: entries(current).filter((save) => save.url !== url) }))
  } catch {
    // See recordUnmerged.
  }
}

const stuckOf = (list, at) => list.map((save) => ({ ...save, minutes: Math.floor((at - Date.parse(save.since)) / 60_000) })).filter((save) => save.minutes * 60_000 >= STUCK_AFTER_MS)

/** Whether fetched main already holds a recorded save of the desk (see `onFetchedMain`), so settling it would close its pull request. Local reads. */
export function hasSettledSave({ root, env, spawnGit = spawnSync }) {
  return entries(readSyncStatus({ root, env })).some((save) => onFetchedMain({ root, save, spawnGit }))
}

// Whether the fetched main already holds the save: it is an ancestor, or every path it changed has the same mode and object on main (or
// a deletion is proven absent) because the same content landed as another commit. Looser evidence is left to settlement, which closes with it. Local
// reads only; anything unreadable is "not proven", so the save stays named.
function onFetchedMain({ root, save, spawnGit }) {
  try {
    const git = runner(spawnGit, root)
    const upstream = upstreamOf(git)
    if (upstream === null) return false
    const main = git(["rev-parse", "--verify", "--quiet", `${upstream.tracking}^{commit}`]).stdout.trim()
    if (!OBJECT_ID.test(main) || git(["cat-file", "-e", `${save.head}^{commit}`]).status !== 0) return false
    if (git(["merge-base", "--is-ancestor", save.head, main]).status === 0) return true
    return exactlyOnMain(git, save.head, main)
  } catch {
    return false
  }
}

/**
 * The desk's saves still unmerged after ten minutes, oldest first, each `{ url, head, branch, base, since, minutes }`. Local read.
 * A save the fetched main already holds (even as a different commit) is not listed: its pull request is closed by settlement.
 */
export function stuckSaves({ root, env, now, spawnGit = spawnSync }) {
  return stuckOf(entries(readSyncStatus({ root, env })), now())
    .filter((save) => !onFetchedMain({ root, save, spawnGit }))
    .sort((a, b) => Date.parse(a.since) - Date.parse(b.since))
}

/** The stuck saves of every desk on this machine, for `drains status`. Never throws. */
export function allStuckSaves({ env, now }) {
  try {
    const dir = path.join(resolveDeskStateDir({ env }), "sync")
    const found = []
    for (const name of readdirSync(dir).filter((file) => file.endsWith(".status.json"))) {
      let record = null
      try { record = JSON.parse(readFileSync(path.join(dir, name), "utf8")) } catch { continue }
      found.push(...stuckOf(entries(record), now()))
    }
    return found.sort((a, b) => Date.parse(a.since) - Date.parse(b.since))
  } catch {
    return []
  }
}

/** Notes the files a save's pull request conflicts on with main, which Desk could not merge by itself. */
function markConflict({ root, env, url, files }) {
  updateSyncStatus(root, env, (current) => {
    const list = entries(current)
    return { [KEY]: [...list.filter((save) => save.url !== url), { ...list.find((save) => save.url === url), conflict: { files } }] }
  })
}

const conflictFiles = (save) => save.conflict?.files ?? []

// What settlement last measured of a save's size, or that it has not (yet) measured one; a missing measurement is never a normal size.
const sizeOfSave = (save) => save.size ?? { unverified: "not_measured_yet" }
const sizeClause = (save) => {
  const size = sizeOfSave(save)
  if (size.unverified !== undefined) return `; its size against Desk's ${MAX_PR_COMMITS}-commit publication limit is not verified (${size.unverified})`
  if (!(size.commits > size.limit)) return ""
  const recovery = typeof size.root === "string" ? `; run ${publicationRecovery(size.root)} to publish the pending work in batches of at most ${size.limit}` : ""
  return `; it has ${size.commits} commits (measured ${size.at}), over Desk's ${size.limit}-commit publication limit, and GitHub lists at most 250 commits for a pull request, so a check that reads its commits cannot see all of a larger one${recovery}. Publishing batches does not rerun a check that already failed on this pull request: whoever is authorized for that check must rerun it`
}

/** One plain sentence per stuck save, naming its PR link, and the files that conflict when Desk could not merge them. */
export const stuckLine = (save) => (conflictFiles(save).length > 0
  ? `Desk save not on main after ${save.minutes} min: ${save.url} conflicts with main in ${conflictFiles(save).join(", ")}, which Desk cannot merge by itself; open the pull request, resolve the conflict and merge it`
  : `Desk save not on main after ${save.minutes} min: ${save.url} (the pull request is still open; Desk retries qualification and merges it or hands it to the merge-when-green relay only after its checks pass)`) + sizeClause(save)

/** `reply` with the stuck saves named, when there are any. A reply that is not an object, or a call with no desk, is returned as it is. */
export function withStuckSaves(reply, { root, env, now }) {
  if (typeof root !== "string" || reply === null || typeof reply !== "object" || Array.isArray(reply)) return reply
  const stuck = stuckSaves({ root, env, now })
  if (stuck.length === 0) return reply
  return {
    ...reply,
    desk_unmerged_saves: stuck.map((save) => ({ pr: save.url, minutes: save.minutes, ...(conflictFiles(save).length > 0 ? { conflicts: conflictFiles(save) } : {}), ...(sizeOfSave(save).commits > sizeOfSave(save).limit ? { commits: sizeOfSave(save).commits, limit: sizeOfSave(save).limit, size_measured_at: sizeOfSave(save).at } : {}), ...(sizeOfSave(save).unverified === undefined ? {} : { size_unverified: sizeOfSave(save).unverified }) })),
    desk_unmerged_note: `${stuck.map(stuckLine).join("; ")}. Tell the operator this save is not merged yet; do not report it as merged.`,
  }
}

// The lines a save's pull request adds, and the file's text on `commit`, for the supersession check.
const FRONTMATTER_KEY = /^([A-Za-z][\w-]*):(?:\s|$)/u

// The mode, type and object of `file` in `commit`'s tree; null when the tree reads fine and has no such path; undefined when the read failed.
function treeEntry(git, commit, file) {
  const read = git(["ls-tree", "-z", commit, "--", file])
  if (read.status !== 0) return undefined
  const line = read.stdout.split("\0").find((entry) => entry.endsWith(`\t${file}`))
  if (line === undefined) return null
  const [mode, type, oid] = line.split("\t")[0].split(" ")
  return { mode, type, oid }
}

/**
 * Evidence that everything a pull request commit changes is already on `main`, or null. A file counts when it is the same on
 * main, when every line the commit adds is on main, or when the commit only sets frontmatter fields that a newer commit on
 * main has since set differently.
 */
function supersession(git, head, main, link) {
  const parent = `${head}^`
  const changed = git(["diff-tree", "--root", "-r", "--name-only", "--no-renames", "--no-commit-id", "-z", head])
  const files = changed.stdout.split("\0").filter(Boolean)
  // A failed or empty read of what the commit changes is no evidence at all.
  if (changed.status !== 0 || files.length === 0) return null
  const headTime = Number(git(["log", "-1", "--format=%ct", head]).stdout.trim())
  const evidence = []
  for (const file of files) {
    const mainEntry = treeEntry(git, main, file)
    const headEntry = treeEntry(git, head, file)
    if (mainEntry === undefined || headEntry === undefined) return null
    // Deleted by the save: superseded only when main has it gone too, as read successfully from both trees.
    if (mainEntry === null || headEntry === null) {
      if (mainEntry === null && headEntry === null) { evidence.push(`${file} is absent on main, as the save left it`); continue }
      return null
    }
    // A mode or type change is a change even when the text is the same.
    if (mainEntry.mode !== headEntry.mode || mainEntry.type !== headEntry.type) return null
    const onMain = git(["cat-file", "blob", `${main}:${file}`])
    const onHead = git(["cat-file", "blob", `${head}:${file}`])
    if (onMain.status !== 0 || onHead.status !== 0) return null
    if (onMain.stdout === onHead.stdout) { evidence.push(`${file} is identical on main (${link(file)})`); continue }
    const had = new Set(git(["cat-file", "blob", `${parent}:${file}`]).stdout.split("\n"))
    const added = onHead.stdout.split("\n").filter((line) => line.trim() !== "" && !had.has(line))
    const mainLines = onMain.stdout.split("\n")
    const missing = added.filter((line) => !mainLines.includes(line))
    if (missing.length === 0) { evidence.push(`every line the save adds to ${file} is already on main (${link(file)})`); continue }
    const newer = Number(git(["log", "-1", "--format=%ct", main, "--", file]).stdout.trim()) > headTime
    const replaced = missing.every((line) => {
      const key = FRONTMATTER_KEY.exec(line)?.[1]
      return key !== undefined && mainLines.some((other) => FRONTMATTER_KEY.exec(other)?.[1] === key)
    })
    if (newer && replaced) { evidence.push(`${file}: the fields the save sets were set again by newer commits on main (${link(file)})`); continue }
    return null
  }
  return evidence
}

// Whether every path the save's commit (a single commit on the commit it was published onto) changes has on `main` the same mode,
// type and object, or is proven absent there when the commit deletes it. A failed read proves nothing.
function exactlyOnMain(git, head, main) {
  const raw = git(["diff-tree", "--root", "-r", "--raw", "--no-renames", "--no-commit-id", "-z", head])
  if (raw.status !== 0) return false
  const fields = raw.stdout.split("\0")
  let changes = 0
  for (let at = 0; fields[at]; at += 2) {
    const [, mode, , oid, status] = fields[at].split(/[ ]/u)
    const file = fields[at + 1]
    const onMain = git(["ls-tree", "-z", main, "--", file])
    if (onMain.status !== 0) return false
    const entry = onMain.stdout.split("\0").find((line) => line.endsWith(`\t${file}`))
    const same = status === "D" ? entry === undefined : entry !== undefined && (entry.startsWith(`${mode} blob ${oid}\t`) || entry.startsWith(`${mode} commit ${oid}\t`))
    if (!same) return false
    changes += 1
  }
  return changes > 0
}

const short = (sha) => sha.slice(0, 12)

// The repository a gh command names: a pull request URL, or `--repo` as `<host>/<owner>/<name>`.
export function repositoryOf(args) {
  const flag = args.indexOf("--repo")
  const text = flag >= 0 ? args[flag + 1] : args.find((arg) => /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+/u.test(arg))?.replace(/^https:\/\//u, "")
  const [host, owner, repo] = typeof text === "string" ? text.split("/") : []
  return host && owner && repo ? { host, owner, repo } : null
}

function ghRun(spawnGit, root, args) {
  /* istanbul ignore next -- only the real spawnSync asks gh which account can reach the repository; tests inject a fake. */
  const repo = spawnGit === spawnSync ? repositoryOf(args) : null
  /* istanbul ignore next -- see above. */
  const env = repo === null ? process.env : ghEnvFor({ ...repo, env: process.env, spawn: spawnSync })
  const result = spawnGit("gh", args, { cwd: root, encoding: "utf8", windowsHide: true, timeout: NETWORK_TIMEOUT_MS, env })
  return { status: result.status, stdout: typeof result.stdout === "string" ? result.stdout : "" }
}

/** Closes a publication PR with the comment saying why, drops its branch and forgets it. Returns whether GitHub closed it. */
export function closeSaved({ spawnGit, root, env, url, comment }) {
  const closed = ghRun(spawnGit, root, ["pr", "close", url, "--delete-branch", "--comment", comment]).status === 0
  if (closed) clearUnmerged({ root, env, url })
  return closed
}

const supersededComment = (main, evidence) => `Superseded: this save is already on main (${short(main)}), so this pull request is closed without merging. Evidence: ${evidence.join("; ")}.`

/** Why a publication PR that a rebuild replaced is closed: superseded when its content is on main without it, else rebuilt as `publication`. */
export const abandonedComment = ({ target, branch, publication }) => publication === undefined
  ? supersededComment(target, [`rebuilding the save on the newest ${branch} landed it directly or left nothing to add`])
  : `Rebuilt on the newest ${branch} as ${publication.url} because ${branch} moved or this pull request conflicted; this pull request is closed in its favour.`

/**
 * Settles every recorded save of the desk at `root` against the newest main (a network step; call it where a fetch is
 * expected). Returns `{ closed, rebased, waiting }` (PR urls), plus `errors` (a message for each size measurement that could not be saved) when there are any; never throws.
 */
export function settleSaves(options) {
  const errors = []
  try {
    const outcome = settle({ ...options, errors })
    if (errors.length === 0) delete outcome.errors
    return outcome
  } catch {
    // A settle that fails leaves the saves recorded, and named; size failures already found are still reported.
    return { closed: [], rebased: [], waiting: [], ...(errors.length === 0 ? {} : { errors }) }
  }
}

/** The line a caller of `settleSaves` writes on its stderr when a size measurement could not be saved, or "" when every one was. */
export const settlementDiagnostic = (outcome) => ((outcome?.errors ?? []).length === 0 ? "" : `[desk-mcp] unmerged saves: ${outcome.errors.join("; ")}\n`)

// A publication PR is armed by the process that opened it; one still open after this long was stranded (that process stopped, or
// its machine is gone), so any desk may take it up and finish it. Younger ones are left to their publisher.
const STRANDED_AFTER_MS = 10 * 60_000

// Open desk/publish/* pull requests against `base` that this desk never recorded (another machine's save, or a record lost) and
// that GitHub reports as conflicting or that have been open past STRANDED_AFTER_MS: recorded from the time they were opened, so
// settlement requalifies and merges them, and they are as loud as any other waiting save.

function adoptConflicting({ spawnGit, root, env, repo, base, known }) {
  const listed = ghRun(spawnGit, root, ["pr", "list", "--repo", repo.full, "--state", "open", "--base", base, "--limit", "200", "--json", "url,headRefName,headRefOid,baseRefName,mergeable,createdAt"])
  for (const pr of JSON.parse(listed.stdout)) {
    if (!pr.headRefName.startsWith("desk/publish/") || known.has(pr.url)) continue
    if (pr.mergeable !== "CONFLICTING" && !(Date.now() - Date.parse(pr.createdAt) > STRANDED_AFTER_MS)) continue
    updateSyncStatus(root, env, (current) => ({ [KEY]: [...entries(current), { url: pr.url, head: pr.headRefOid, branch: pr.headRefName, base, since: pr.createdAt }] }))
  }
}

/** Records what settlement measured of a save's size, replacing any earlier measurement so a failed lookup never leaves an old count looking current.
 *  A write that fails is added to `outcome.errors`; the earlier measurement then still shows the time it was taken. */
function recordSize({ root, env, url, size, outcome, previous }) {
  try {
    updateSyncStatus(root, env, (current) => {
      const list = entries(current)
      if (!list.some((save) => save.url === url)) return {}
      return { [KEY]: list.map((save) => (save.url === url ? { ...save, size } : save)) }
    })
  } catch (error) {
    const shown = Number.isInteger(previous?.commits) ? `Desk still shows the earlier count of ${previous.commits}, measured ${previous.at}` : "no measurement is recorded, so the size stays unverified"
    ;(outcome.errors ??= []).push(`${url}: size not recorded (${redactCredentialLikeText(String(error?.message ?? error)).slice(0, 200)}); ${shown} until a later settlement saves a new one`)
  }
}

// The commits of the save's head beyond the base GitHub reports for its pull request, read from local objects only.
function sizeOf({ git, save, view, root }) {
  const base = view.baseRefOid
  if (!OBJECT_ID.test(String(base))) return { unverified: "base_unknown" }
  if (!OBJECT_ID.test(String(view.headRefOid))) return { unverified: "pull_request_head_unreported" }
  if (view.headRefOid !== save.head) return { unverified: "pull_request_head_changed" }
  if (git(["cat-file", "-e", `${base}^{commit}`]).status !== 0) return { unverified: "base_not_local" }
  if (git(["cat-file", "-e", `${save.head}^{commit}`]).status !== 0) return { unverified: "head_not_local" }
  const counted = git(["rev-list", "--count", `${base}..${save.head}`])
  if (counted.status !== 0 || !/^\d+$/u.test(counted.stdout.trim())) return { unverified: "count_failed" }
  return { commits: Number(counted.stdout.trim()), limit: MAX_PR_COMMITS, base, root, at: new Date().toISOString() }
}

function settle({ root, env, spawnGit, clock, errors }) {
  const outcome = { closed: [], rebased: [], waiting: [] }
  if (errors !== undefined) outcome.errors = errors
  const git = runner(spawnGit, root)
  const upstream = upstreamOf(git)
  let list = entries(readSyncStatus({ root, env }))
  let repo = null
  if (upstream !== null) {
    try { repo = repository(git(["remote", "get-url", upstream.remote]).stdout.trim()) } catch { repo = null }
  }
  if (repo !== null) {
    try {
      adoptConflicting({ spawnGit, root, env, repo, base: upstream.merge.replace(/^refs\/heads\//u, ""), known: new Set(list.map((save) => save.url)) })
      list = entries(readSyncStatus({ root, env }))
    } catch {
      // Finding strays is best effort; the recorded saves are still settled.
    }
  }
  if (list.length === 0) return outcome
  if (upstream === null || git(["fetch", "--quiet", "--no-tags", upstream.remote, `+${upstream.merge}:${upstream.tracking}`], NETWORK_TIMEOUT_MS).status !== 0) {
    for (const save of list) recordSize({ root, env, url: save.url, size: { unverified: "fetch_failed" }, outcome, previous: save.size })
    outcome.waiting.push(...list.map((save) => save.url))
    return outcome
  }
  const main = git(["rev-parse", upstream.tracking]).stdout.trim()
  for (const save of list) {
    const viewed = ghRun(spawnGit, root, ["pr", "view", save.url, "--json", "state,mergeable,baseRefOid,headRefOid"])
    let view
    try { view = JSON.parse(viewed.stdout) } catch { view = null }
    if (viewed.status !== 0 || view === null) { recordSize({ root, env, url: save.url, size: { unverified: "pull_request_unreadable" }, outcome, previous: save.size }); outcome.waiting.push(save.url); continue }
    if (view.state !== "OPEN") { clearUnmerged({ root, env, url: save.url }); continue }
    if (git(["cat-file", "-e", `${save.head}^{commit}`]).status !== 0) git(["fetch", "--quiet", "--no-tags", upstream.remote, `refs/heads/${save.branch}`], NETWORK_TIMEOUT_MS)
    recordSize({ root, env, url: save.url, size: sizeOf({ git, save, view, root }), outcome, previous: save.size })
    if (git(["merge-base", "--is-ancestor", save.head, main]).status === 0) { clearUnmerged({ root, env, url: save.url }); continue }
    const evidence = supersession(git, save.head, main, (file) => `https://${repo?.full ?? ""}/blob/${main}/${file.split("/").map(encodeURIComponent).join("/")}`)
    if (evidence !== null) {
      if (closeSaved({ spawnGit, root, env, url: save.url, comment: supersededComment(main, evidence) })) outcome.closed.push(save.url)
      else outcome.waiting.push(save.url)
      continue
    }
    if (view.mergeable !== "CONFLICTING") {
      try {
        const policy = publicationPolicy(git, main)
        if (policy !== null) {
          publishPullRequest({ git, spawnGit, root, upstream, head: save.head, onto: main, policy, clock, track: savesFor({ root, env, now: Date.now }) })
          continue
        }
      } catch {
        // Qualification still pending or refused: retain the receipt for the next settlement and status reply.
      }
      outcome.waiting.push(save.url)
      continue
    }
    const rebased = rebaseSave({ git, spawnGit, root, env, upstream, save, main, clock })
    if (rebased === "rebased") outcome.rebased.push(save.url)
    else outcome.waiting.push(save.url)
  }
  return outcome
}

// Builds the save on the newest main (Desk's card and log conflict rules apply) and publishes it again; the old PR is closed
// once the new one exists.
function rebaseSave({ git, spawnGit, root, env, upstream, save, main, clock }) {
  let policy
  try { policy = publicationPolicy(git, main) } catch { return "waiting" }
  if (policy === null) return "waiting"
  const paths = deliveryPaths({ root, env })
  const prefix = git(["rev-parse", "--show-prefix"]).stdout.trim()
  const built = replay({ git, spawnGit, paths, onto: main, commits: [save.head], prefix })
  removeWorktree(git, paths)
  if (built.skipped.length > 0) markConflict({ root, env, url: save.url, files: [...new Set(built.skipped.flatMap((skip) => skip.paths))] })
  if (built.error !== undefined || built.skipped.length > 0 || !OBJECT_ID.test(built.head) || built.head === main) return "waiting"
  let receipt
  try {
    receipt = publishPullRequest({ git, spawnGit, root, upstream, head: built.head, onto: main, policy, clock, track: savesFor({ root, env, now: Date.now }) }).receipt
  } catch (error) {
    receipt = error.publication
  }
  if (receipt === undefined) return "waiting"
  return closeSaved({ spawnGit, root, env, url: save.url, comment: `Rebased onto ${short(main)} as ${receipt.url} because it conflicted with main; this pull request is closed in its favour.` }) ? "rebased" : "waiting"
}

// The note tool: one Crew member's agent leaves another member a dated, attributed note, which that member's
// session start lists until they acknowledge it.
//
// Leaving (`to`, `subject`, `body`) writes one new file, `desks/<recipient>/_inbox/<date>-<sender>-<slug>-<unique>.md`, and nothing else. The
// sender is the session's person, never a value the caller supplies, and the recipient must be on the workspace's roster
// (`_meta/desks.md`), checked here and again on the default branch. The write goes through Crew's shared-write protocol
// (shared-write.js): a pull request the tool opens and merges at once, so it never touches another member's desk in this
// checkout. An exact duplicate of a note already in the recipient's inbox, open or acknowledged, is refused.
//
// Acknowledging (`ack`) is the recipient's own write: it marks the note acknowledged on their desk and commits it. The file stays.
// The file format and the session-start read live in runtime/inbox.js.

import { promises as fs, readdirSync, readFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { randomBytes } from "node:crypto"
import { spawnSync } from "node:child_process"
import { slugify } from "../util/fm.js"
import { resolveWriteTarget } from "../util/paths.js"
import { isGitRepository, hasUnstagedWork, headHoldsStaged } from "../util/git-stage.js"
import { chooseAccount as chooseAccountDefault, ghRunner } from "../factory/flush.js"
import { withAmbientToken } from "../runtime/boot.js"
import { schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"
import { crewWorkspace, parseCrewRoster } from "../desk/crew-roster.js"
import { INBOX, acknowledgeNote, parseNote, renderNote } from "../runtime/inbox.js"
import { stageAndCommitFiles } from "./_card-commit.js"
import { commitFailureWords, heldFileRouteFor, pullRequestRoute, retryRoute, UNFINISHED, withNext } from "../util/route-around.js"
import { Failed, githubStore, pause, requireSharedPublication, runGit, sharedWrite } from "./shared-write.js"

// Every field the note tool reads off `input`; __tests__/tool_schema_parity.test.js checks these against tool-schemas.js.
export const NOTE_FIELDS = ["to", "subject", "body", "related", "ack"]

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const SUBJECT_MAX = 120
const BODY_MAX = 8000
const RELATED_MAX = 10
const SCHEME = /^[a-z][a-z0-9+.-]*:/iu

/** `date` as ISO 8601 local time with its UTC offset, to the second: 2026-10-30T13:05:06-07:00. */
export function localIso(date) {
  const offset = -date.getTimezoneOffset()
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19)
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")
  const minutes = String(Math.abs(offset) % 60).padStart(2, "0")
  return `${local}${offset < 0 ? "-" : "+"}${hours}:${minutes}`
}

/** The note's file name: its date, its sender, its subject as a slug (at most 40 characters) and a unique ending. */
export function noteFileName({ date, from, subject, unique }) {
  const slug = slugify(subject).slice(0, 40).replace(/-+$/u, "")
  return `${date}-${from}-${slug === "" ? "note" : slug}-${unique}.md`
}

function workspaceOf(deskRoot, tool) {
  const workspace = crewWorkspace(deskRoot)
  if (!workspace.crew) throw Object.assign(new Error(`${tool}: Use a Crew shared workspace for notes: notes are for a Crew shared workspace, and this desk is not one`), { code: "note_use_a_crew_shared_workspace" })
  return workspace
}

// The session's person, who sends or receives: never a value the caller supplies.
function personOf(person, tool) {
  const alias = typeof person === "string" ? person.trim() : ""
  if (!ALIAS.test(alias)) throw Object.assign(new Error(`note: Call desk_status to see why this session has no person: this session has no person, so the note would have no ${tool === "leave" ? "sender" : "recipient"}; call desk_status to see why`), { code: "note_call_desk_status_to_see" })
  return alias
}

function textOf(value, name) {
  if (typeof value !== "string" || value.trim() === "") throw Object.assign(new Error(`note: Pass the missing argument as a string: \`${name}\` is required (string)`), { code: "note_is_required_string" })
  return value.trim()
}

// What a note that was left tells its sender: one to themselves, and one too long to be read as it was sent. Null for neither.
function sentNote({ from, to, subject, body, related }) {
  const long = [
    subject.length > SUBJECT_MAX ? `session start shows only the first ${SUBJECT_MAX} characters of its subject` : null,
    body.length > BODY_MAX ? `its body is ${body.length} characters` : null,
    related.length > RELATED_MAX ? `it has ${related.length} links` : null,
  ].filter((part) => part !== null)
  return {
    ...(to === from ? { self_note: "Use a task or desk_save for a note to yourself next time. This one is in your own inbox, where everyone in the workspace can read it." } : {}),
    ...(long.length > 0 ? { length_note: `Keep a note short so it gets read. This one went out whole, but ${long.join(", and ")}.` } : {}),
  }
}

// An https URL with no credentials in it, or a path inside the repository: never absolute, never climbing out.
function relatedEntry(entry) {
  if (typeof entry !== "string") return null
  const value = entry.trim()
  if (value === "" || /[\u0000-\u001f\u007f]/u.test(value)) return null
  if (SCHEME.test(value)) {
    let url
    try {
      url = new URL(value)
    } catch {
      return null
    }
    return url.protocol === "https:" && url.username === "" && url.password === "" ? value : null
  }
  if (value.startsWith("/") || value.includes("\\") || value.split("/").some((part) => part === ".." || part === ".")) return null
  return value
}

function relatedOf(value) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw Object.assign(new Error("note: Pass `related` as a list of links: `related` must be a list of links"), { code: "note_related_must_be_a_list" })
  return value.map((entry) => {
    const link = relatedEntry(entry)
    if (link === null) throw Object.assign(new Error("note: Give each `related` entry as an https URL or a repository path: each `related` entry must be an https URL or a path in this repository (relative, with no .. or .)"), { code: "note_each_related_entry_must_be" })
    return link
  })
}

const readText = (file) => {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

const notesIn = (dir) => {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".md")).sort()
  } catch {
    return []
  }
}

/**
 * Leave a note (no `ack`)
 *
 * Input: { to, subject, body, related? }. `to` is a member's alias; `subject` is one line (line breaks are joined); `body`
 * the sender agent's own explanation; `related` https URLs or paths in the workspace. A longer note than is likely to be read
 * (120 and 8000 characters, 10 links) is left whole, with `length_note`; one to the sender carries `self_note`.
 * Input errors throw before any remote work.
 *
 * Returns { status: "merged" | "pr_open" | "duplicate" | "failed", to, note, repo, message, ... }: `note` is the note's
 * path (for a duplicate, the existing note's, with `note_status`); `pr`, `branch`, `commit`, `account`, `reason` and
 * `stage` as the shared write reports them. The note is left only when `status` is "merged". A "failed" or "pr_open" answer
 * carries `route_around`, which finishes it by hand (the pull request is merged, or the same note is left again).
 */
export async function leaveNote({ deskRoot, input, person = null, env = process.env, spawnGit = spawnSync, gh = withAmbientToken(ghRunner(), process.env), chooseAccount = chooseAccountDefault, tmpRoot = os.tmpdir(), wait = pause, now = () => new Date() }) {
  requireSharedPublication(env)
  const created = localIso(now())
  const roster = workspaceOf(deskRoot, "note").roster
  const from = personOf(person, "leave")
  const { to: rawTo, subject: rawSubject, body: rawBody, related: rawRelated } = input
  if (typeof rawTo !== "string" || rawTo.trim() === "") throw Object.assign(new Error("note: Pass `to`: `to` is required: the alias of the member the note is for"), { code: "note_to_is_required_the_alias" })
  const to = rawTo.trim()
  if (!ALIAS.test(to)) throw Object.assign(new Error("note: Pass `to` as a member's alias: `to` must be a member's alias, as in _meta/desks.md"), { code: "note_to_must_be_a_member" })
  if (!roster.some((row) => row.alias === to)) throw Object.assign(new Error(`note: Pass the alias of a member who has joined: ${to} has not joined this workspace (no row in _meta/desks.md), so no session of theirs would see the note`), { code: "note_has_not_joined_this_workspace" })
  const subject = textOf(rawSubject, "subject").replace(/\s*[\r\n]\s*/gu, " ")
  const body = textOf(rawBody, "body")
  const related = relatedOf(rawRelated)
  const origin = githubStore(deskRoot, spawnGit)
  if (origin === null) throw Object.assign(new Error("note: Give the workspace a GitHub origin: a note is delivered through a GitHub pull request, and this workspace's origin is not on GitHub"), { code: "note_a_note_is_delivered_through" })
  const name = noteFileName({ date: created.slice(0, 10), from, subject, unique: randomBytes(3).toString("hex") })
  const inbox = `desks/${to}/${INBOX}`
  const text = renderNote({ from, to, created, subject, related, body })
  const content = parseNote(text).content
  const result = { to, note: `${inbox}/${name}`, repo: origin }
  let existing = null
  // Runs on a fresh checkout of the default branch, holding only the roster and the recipient's inbox.
  const write = async (tree) => {
    const members = parseCrewRoster(readText(path.join(tree, "_meta", "desks.md"))) ?? []
    if (!members.some((row) => row.alias === to)) throw new Failed("member", `${to} is not on the roster in _meta/desks.md on the default branch of ${result.repo}`)
    for (const link of related) {
      if (!SCHEME.test(link) && !runGit(["cat-file", "-e", `HEAD:${link}`], { cwd: tree, spawnGit }).ok) throw new Failed("related", `${link} is not on the default branch of ${result.repo}`)
    }
    const dir = path.join(tree, ...inbox.split("/"))
    for (const each of notesIn(dir)) {
      const other = parseNote(readText(path.join(dir, each))) ?? {}
      if (other.from === from && other.subject === subject && other.content === content) {
        existing = { note: `${inbox}/${each}`, status: other.status }
        return null
      }
    }
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, name), text, "utf8")
    return true
  }
  let outcome
  try {
    outcome = await sharedWrite({
      top: deskRoot, origin, result, write, spawnGit, gh, chooseAccount, tmpRoot, wait, env,
      tmpPrefix: "desk-note-",
      sparse: ["/_meta/desks.md", `/${inbox}/`],
      add: [result.note],
      branch: `note/${to}-${slugify(subject).slice(0, 30)}-${Date.now().toString(36)}`,
      // GitHub refuses a title over 256 characters.
      title: [...`Note for ${to}: ${subject}`].slice(0, 200).join(""),
      commitMessage: `Note for ${to}: ${subject}`,
      prBody: () => `Leaves ${to} a note from ${from}, written by Desk's note tool: ${result.note}`,
      closeComment: `${to}'s inbox already holds this note.`,
    })
  } catch (error) {
    // Any failure once the remote work starts is reported, not thrown; anything else (a bug) is thrown.
    if (!(error instanceof Failed)) throw error
    const open = result.pr ? ` The pull request ${result.pr} is open, on branch ${result.branch}.` : ""
    // Nothing reached the recipient's inbox: a pull request that opened is merged by hand, else the same note is left again.
    const route = result.pr
      ? pullRequestRoute(result.pr)
      : retryRoute({
        summary: `The note to ${to} did not reach the default branch of ${result.repo}, so ${to} does not see it yet.`,
        landed: { argv: ["gh", "api", `repos/${result.repo}/contents/${result.note}`, "--jq", ".path"], expect: `exits 0 and prints ${result.note}` },
        tool: "note",
        arguments: { to, subject, body, related },
      })
    return withNext({ ...result, status: "failed", stage: error.stage, reason: error.message, route_around: route, message: `Fix what the parentheses name, then call it again: Not left: the note stopped at ${error.stage} (${error.message}).${open}` }, result.pr ? UNFINISHED.PULL_REQUEST : UNFINISHED.UNPUBLISHED)
  }
  if (outcome.status === "unchanged") {
    return { ...result, status: "duplicate", note: existing.note, note_status: existing.status, message: `Leave a different note if you have something new to say: Not left: ${to} already has this note from you (${existing.note}, ${existing.status}).` }
  }
  if (outcome.status === "pr_open") {
    return withNext({ ...result, ...sentNote({ from, to, subject, body, related }), status: "pr_open", reason: outcome.reason, route_around: outcome.route_around, message: `Wait for the pull request to merge, or merge it yourself: Not delivered yet: the pull request ${result.pr} is open on branch ${result.branch} and has not merged (${outcome.reason}). ${to} sees the note once it merges.` }, UNFINISHED.PULL_REQUEST)
  }
  return { ...result, ...sentNote({ from, to, subject, body, related }), status: "merged", commit: outcome.commit, message: `Left for ${to}: merged in ${result.pr}. ${to}'s session start lists it until they acknowledge it with the note tool's ack. Everyone in the workspace can read it.` }
}

/**
 * Acknowledge a note (`ack`)
 *
 * Input: { ack }: the path session start listed (`desks/<you>/_inbox/<file>.md`) or the file name. Only a note in the
 * session person's own inbox. Marks it acknowledged, with the time, and commits it when the file held no uncommitted
 * changes; the file stays.
 *
 * Returns { status: "acknowledged" | "unchanged", note, from, subject, committed, message, commit? }: `commit` is
 * `{ status: "failed", reason }` when the commit failed. The sender sees the acknowledgement once the desk syncs.
 */
export async function ackNote({ deskRoot, input, person = null, spawnGit = spawnSync, schedulePush = schedulePushDefault, search, now = () => new Date() }) {
  const at = localIso(now())
  workspaceOf(deskRoot, "note")
  const alias = personOf(person, "ack")
  const own = `desks/${alias}/${INBOX}`
  const note = input.ack
  if (typeof note !== "string" || note.trim() === "") throw Object.assign(new Error("note: Pass `ack`: `ack` is required: the path session start listed, or the note's file name"), { code: "note_note_is_required_the_path" })
  const value = note.trim().replace(/\\/gu, "/")
  const name = value.includes("/") ? (path.posix.dirname(value) === own ? path.posix.basename(value) : "") : value
  if (!/^[^/.][^/]*\.md$/u.test(name)) throw Object.assign(new Error(`note: Pass the path session start listed: you can acknowledge only a note in your own inbox, ${own}/: pass the path session start listed`), { code: "note_you_can_acknowledge_only_a" })
  const rel = `${own}/${name}`
  const file = await resolveWriteTarget({ deskRoot, person: alias, segments: [INBOX, name], createPersonRoot: false })
  let text
  try {
    text = await fs.readFile(file, "utf8")
  } catch {
    throw Object.assign(new Error(`note: Check the track and slug, then try again: there is no note ${rel}`), { code: "note_there_is_no_note" })
  }
  const parsed = parseNote(text)
  const next = acknowledgeNote(text, at)
  const dir = path.dirname(file)
  const isGit = isGitRepository(dir, spawnGit)
  const message = `note ack: ${name}`
  if (next === null) {
    if (parsed?.status !== "acknowledged") throw Object.assign(new Error(`note: Pass a note from your inbox: ${rel} is not a note (no open or acknowledged status in its frontmatter)`), { code: "note_is_not_a_note_no" })
    const result = { status: "unchanged", note: rel, from: parsed.from, subject: parsed.subject }
    if (isGit && !headHoldsStaged(dir, [name], spawnGit)) {
      const route_around = heldFileRouteFor({ dir, names: [name], message, change: "the acknowledgement", deskRoot })
      return withNext({ ...result, committed: false, code: "note_ack_pending", message: `Check route_around before saving ${rel}: Desk could not confirm the acknowledgement was committed.`, route_around })
    }
    return { ...result, committed: isGit && !hasUnstagedWork(dir, [name], spawnGit), message: `Leave it as it is: ${rel} is already acknowledged.` }
  }
  // Checked before this call's own write, so a change someone else left in the file is never committed as this call's.
  const stage = isGit && !hasUnstagedWork(dir, [name], spawnGit)
  await fs.writeFile(file, next, "utf8")
  search?.noteChange(rel)
  const commit = stage ? stageAndCommitFiles(dir, [name], message, spawnGit, deskRoot) : undefined
  const committed = stage && commit === undefined
  if (committed) schedulePush({ root: deskRoot })
  // A commit Desk cannot read back is unknown (R5): `committed` is null, never a false that claims the note is not committed.
  const unknown = commit?.status === "unknown"
  const result = { status: "acknowledged", note: rel, from: parsed.from, subject: parsed.subject, committed: unknown ? null : committed }
  if (commit !== undefined) result.commit = commit
  const why = !isGit ? "this desk is not a Git checkout" : commit === undefined ? "the note already held uncommitted changes, so Desk left it for you to commit" : commitFailureWords(commit)
  result.message = committed
    ? `Acknowledged ${rel} from ${parsed.from}. It is committed, and ${parsed.from} sees it once your desk syncs.`
    : unknown
      ? `Acknowledged ${rel} from ${parsed.from} on this machine; ${why}, so ${parsed.from} may not see it yet.`
      : `Acknowledged ${rel} from ${parsed.from} on this machine, but not committed (${why}), so ${parsed.from} does not see it yet.`
  return withNext(result)
}

/** The `note` tool: `ack` acknowledges a note in the session person's own inbox; otherwise it leaves one for `to`. */
export async function note(args) {
  return args.input?.ack !== undefined ? ackNote(args) : leaveNote(args)
}

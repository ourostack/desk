// The one-time tidy (M4-5): the state the `02-tidy-desk` migration reads and
// the one file it writes.
//
// Ruling (2026-09-25): the migration's Detect fires when the doctor reports
// organization findings in this session's own desk subtree and that
// subtree's `_meta/organization.json` does not record `tidy_version: 1`.
// `stale_task` findings do not count (fix-round ruling): the tidy never
// changes a task's status, so a stale task alone gives it nothing to do. The
// tidy itself is agent work done with the Desk tools; this module only
// reports what the doctor sees, checks that tidying is safe right now, and
// writes the record once the tidy is committed.
//
// It runs from `scripts/tidy-status.js`, straight from the installed plugin,
// where no npm dependency is installed. Everything it imports is
// dependency-free: `organization.js` falls back to its own card reader.
//
// The same desk the tools use (fix-round ruling): the driver passes the
// Desk MCP's own root and person from `desk_status` (`--root`, `--person`).
// The script also resolves the desk on its own — the root the way the Desk
// MCP finds one, and on a crew desk the person from the crew roster's
// identity column, with `DESK_PERSON` as an override — and the report stops
// with one line when the two disagree. On a crew desk where no person
// resolves, Detect still fires so the tidy can say so in one line: it is
// never silent there.
//
// A crew desk is one whose `_meta/desks.md` holds the crew roster table
// (`crew-roster.js`). A single-owner hub keeps a routing registry in that
// file and a spoke keeps a pointer there; both are tidied at their root.
//
// A desk that is not a Git work tree is never tidied: tidying is safe only
// because every move goes through Git and can be undone.
//
// Ruling (2026-09-27, review of the startup-hook change): the startup hooks
// tell the agent to run the tidy whenever Detect fires, so Detect must not
// fire when the tidy cannot make progress. Two sessions may both start it: the
// report lists uncommitted changes, its steps leave those alone, and staged
// moves that fix findings show that another session is already tidying.
//
// - Something in the way now (no person resolves, the tools and the script
//   disagree about the desk, Git is mid-merge). Detect looks each time, prints
//   `held: <reason>` and exits 1, so the hooks show one line with the reason
//   instead of the instruction. Nothing is recorded.
// - A person's "not now". `--defer <reason>`, the one hold there is, keeps
//   Detect quiet the same way until the desk's latest commit or uncommitted
//   changes differ, or HOLD_MAX_MS passes.
// - The `gh` identity lookup. In Detect, a cold identity cache starts the
//   lookup in a background process that writes the cache, and Detect does
//   not fire this time, so a slow `gh` never holds up session start and the
//   next session start has the identity.

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { spawn as spawnChild, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { defineCli, defineCommand } from "../lib/ouro-ui/registry/ouro/ax/ax-command.ts"
import { runCli } from "../lib/ouro-ui/registry/ouro/ax/cli.ts"
import { loadFrontmatterParser, organizationFindings, redactedRelPath, REDACTED_SEGMENT } from "./organization.js"
import { operatorNames } from "./naming.js"
import { crewWorkspace, readCrewRoster } from "./crew-roster.js"
import { localMember } from "./crew-member.js"
import { hasUnstagedWork } from "../util/git-stage.js"
import { installCardGuard } from "./card-commit-guard.js"
import { assertNotRealStateUnderTest } from "../runtime/test-state-guard.js"
import {
  expandHome,
  personPrefix,
  resolveActivationConfigPath,
  resolveDeskRootWithSource,
} from "../util/paths.js"
import { readOnlyEnv } from "../util/read-only-git.js"

const parseFrontmatter = loadFrontmatterParser()

export const TIDY_VERSION = 1
export const ORGANIZATION_RECORD = path.join("_meta", "organization.json")

// Findings the tidy acts on. `stale_task` is reported, never acted on, and so is `stale_quarantine`: the tidy deletes nothing and leaves ignored files where they are.
const REPORT_ONLY_CODES = new Set(["stale_task", "stale_sibling_draft", "aging_snapshot", "stale_quarantine"])

const IN_PROGRESS_MARKERS = [
  ["MERGE_HEAD", "a merge"],
  ["rebase-merge", "a rebase"],
  ["rebase-apply", "a rebase"],
  ["CHERRY_PICK_HEAD", "a cherry-pick"],
  ["REVERT_HEAD", "a revert"],
]

const COMMAND_TIMEOUT_MS = 10_000
// Nobody waits for the background identity lookup, so its limit only has to end one that hangs: a busy computer may need far longer than 10 s.
const BACKGROUND_IDENTITY_TIMEOUT_MS = 5 * 60_000

// The `gh` identity lookup is cached in Desk's state folder, keyed by the
// desk root, so Detect makes no network call at most session starts (fix
// round 2): a found identity for 24 hours, a failed lookup for 1 hour.
const IDENTITY_FOUND_TTL_MS = 24 * 60 * 60 * 1000
const IDENTITY_FAILED_TTL_MS = 60 * 60 * 1000

// A hold lapses after this even when nothing changed, so the tidy is tried
// again now and then.
export const HOLD_MAX_MS = 7 * 24 * 60 * 60 * 1000
const HOLD_FILE = "desk-tidy-hold.json"
// What `--report` listed, kept until the record is written: the card tools commit what they fix, so this is how `--write-record` sees their work (#4462).
const REPORTED_FILE = "desk-tidy-reported.json"
const TIDY_STATUS_SCRIPT = fileURLToPath(new URL("../../scripts/tidy-status.js", import.meta.url))

/** `{ schema_version: 1, tidy_version: 1, tidied_at: <iso> }` */
export function organizationRecord(now = new Date()) {
  return { schema_version: 1, tidy_version: TIDY_VERSION, tidied_at: now.toISOString() }
}

/** The parsed record under `subtree`, or null when it is missing or unreadable. */
export function readOrganizationRecord(subtree) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(subtree, ORGANIZATION_RECORD), "utf8"))
    return parsed !== null && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}

function tidied(record) {
  return typeof record?.tidy_version === "number" && record.tidy_version >= TIDY_VERSION
}

function run(spawn, command, args, timeout = COMMAND_TIMEOUT_MS) {
  try {
    return spawn(command, args, { windowsHide: true, encoding: "utf8", timeout, env: readOnlyEnv() })
  } catch {
    return { status: 1, stdout: "" }
  }
}

function isGitWorkTree(root, spawnGit) {
  const result = run(spawnGit, "git", ["-C", root, "rev-parse", "--is-inside-work-tree"])
  return result.status === 0 && result.stdout.trim() === "true"
}

function real(p) {
  try {
    return realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

function samePath(a, b) {
  return real(a) === real(b)
}

function resolveRoot({ env, cwd, homeDir }) {
  try {
    const hostProjectRoot = hasText(env.CLAUDE_PROJECT_DIR) ? env.CLAUDE_PROJECT_DIR : undefined
    return resolveDeskRootWithSource({
      activationConfigPath: resolveActivationConfigPath({ env }),
      env,
      cwd,
      homeDir,
      hostProjectRoot,
      projectRootHint: hostProjectRoot === undefined ? cwd : undefined,
    }).root
  } catch {
    return null
  }
}

function hasText(value) {
  return typeof value === "string" && value.trim() !== ""
}

/** The identity cache file in Desk's state folder (`$XDG_STATE_HOME`, else `~/.local/state`). */
export function identityCachePath({ env, homeDir = os.homedir() }) {
  const stateHome = hasText(env.XDG_STATE_HOME)
    ? path.resolve(expandHome(env.XDG_STATE_HOME.trim(), homeDir))
    : path.join(homeDir, ".local", "state")
  return path.join(stateHome, "ouroboros-skills", "desk", "identity-cache.json")
}

function readIdentityCache(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function freshEntry(entry, now) {
  if (entry === null || typeof entry !== "object") return false
  if (typeof entry.checked_at !== "number" || !(typeof entry.identity === "string" || entry.identity === null)) return false
  const age = now - entry.checked_at
  const ttl = entry.identity === null ? IDENTITY_FAILED_TTL_MS : IDENTITY_FOUND_TTL_MS
  return age >= 0 && age < ttl
}

// The GitHub login `gh` reports, through the cache. A cache that cannot be
// written only costs a lookup next time.
// With `spawnBackground`, a cold cache starts `tidy-status.js
// --refresh-identity` in its own process group and returns undefined: the
// lookup finishes and writes the cache even when the caller is stopped.
function ghIdentity(root, { env, spawnGh, homeDir, now, spawnBackground, timeout, clock = () => now }) {
  const file = identityCachePath({ env, homeDir })
  const key = real(root)
  const cache = readIdentityCache(file)
  if (freshEntry(cache[key], now)) return cache[key].identity
  if (spawnBackground !== undefined) {
    try {
      spawnBackground(process.execPath, [TIDY_STATUS_SCRIPT, "--refresh-identity", "--root", root], { env, detached: true, stdio: "ignore", windowsHide: true }).unref()
    } catch {
      // Could not start it: the next Detect tries again.
    }
    return undefined
  }
  const result = run(spawnGh, "gh", ["api", "user", "--jq", ".login"], timeout)
  const identity = result.status === 0 && hasText(result.stdout) ? result.stdout.trim() : null
  // Another lookup may have ended meanwhile: keep what it wrote, and never replace its answer with this one's failure. The time is
  // read again, because an answer found after this lookup started would otherwise look like one from the future.
  const latest = readIdentityCache(file)
  const ended = clock()
  if (identity === null && freshEntry(latest[key], ended)) return latest[key].identity
  try {
    assertNotRealStateUnderTest(path.dirname(file), { env })
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify({ ...latest, [key]: { identity, checked_at: ended } }, null, 2)}\n`)
  } catch {
    // Unwritable state folder: the next Detect looks the identity up again.
  }
  return identity
}

/**
 * The person this script resolves for `root`: `DESK_PERSON` when set, else,
 * on a crew desk, the alias whose `identity` matches this session's
 * identity (`DESK_IDENTITY`, else the cached `gh` login), else null.
 * `roster` is the desk's already parsed crew roster (null for a desk that has
 * none); when it is left out, it is read from `root`. A desk without a crew
 * roster has no person, so no identity is looked up for it. With
 * `spawnBackground`, a cold `gh` lookup runs in the background and the result
 * is undefined: not known yet.
 */
export function resolvePerson(root, { env, spawnGh = spawnSync, homeDir = os.homedir(), now = Date.now(), roster, spawnBackground }) {
  if (hasText(env.DESK_PERSON)) return env.DESK_PERSON.trim()
  if (root === null) return null
  const rows = (roster === undefined ? readCrewRoster(root) : roster)?.filter((row) => row.alias !== "")
  if (rows === undefined || rows.length === 0) return null
  // The Desk tools' own resolver first (crew-member.js): DESK_IDENTITY, then the logins signed in to gh. Only when gh lists
  // none, or several signed-in accounts are on the roster, does the cached `gh api user` login decide, as before.
  const member = localMember({ deskRoot: root, env, homeDir, workspace: { crew: true, roster: rows } })
  if (member.pending === undefined) return member.person
  const identity = ghIdentity(root, { env, spawnGh, homeDir, now, spawnBackground })
  if (identity === undefined || identity === null) return identity
  const pool = member.pending === "choose" ? member.candidates : rows
  const row = pool.find((candidate) => candidate.identity.toLowerCase() === identity.toLowerCase())
  return row === undefined ? null : row.alias
}

function base(fields, reason) {
  return { ...fields, applicable: false, reason, needed: false, unresolved_person: false, tidy_version: null, findings: [] }
}

/**
 * tidyStatus({ root?, person?, env, cwd?, homeDir?, now?, spawnGit?, spawnGh?, spawnBackground? }) ->
 *   { root, person, subtree, resolved, mismatch: false|"root"|"person", applicable, reason, needed,
 *     unresolved_person, tidy_version, findings }
 *
 * Read-only, except that `spawnBackground` lets a cold identity lookup run
 * in the background (see `ghIdentity`); until it lands, `needed` is false.
 * `root`/`person` are the Desk tools' own (from `desk_status`); without
 * `root` the script's own resolution is used. `needed` is the Detect
 * predicate, before any hold (see `heldReason`).
 */
export function tidyStatus({
  root,
  person,
  env,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  now,
  spawnGit = spawnSync,
  spawnGh = spawnSync,
  spawnBackground,
}) {
  const resolvedRoot = resolveRoot({ env, cwd, homeDir })
  const bound = hasText(root)
  const deskRoot = bound ? path.resolve(root) : resolvedRoot
  // Read once: the crew workspace check decides crew mode, and its roster
  // resolves the person.
  const workspace = crewWorkspace(deskRoot)
  const lookedUp = resolvePerson(deskRoot, { env, spawnGh, homeDir, now: now ?? Date.now(), roster: workspace.roster, spawnBackground })
  const resolvedPerson = lookedUp ?? null
  const alias = bound ? (hasText(person) ? person.trim() : null) : resolvedPerson
  const resolved = { root: resolvedRoot, person: resolvedPerson }
  // "root" when the script finds another desk (or none), "person" when it
  // resolves another person (or none) for the same desk, false otherwise.
  let mismatch = false
  if (bound && (resolvedRoot === null || !samePath(resolvedRoot, deskRoot))) mismatch = "root"
  else if (bound && resolvedPerson !== alias) mismatch = "person"
  const fields = { root: deskRoot, person: alias, subtree: null, resolved, mismatch }

  if (deskRoot === null) return base(fields, "no desk is bound")
  if (lookedUp === undefined) return base(fields, "this session's GitHub identity is still being looked up")
  // A crew workspace is one whose `_meta/desks.md` holds the crew roster, or
  // one it cannot rule out (see `crewWorkspace`). A hub's routing registry or
  // a spoke's pointer in that file is not one: that desk is tidied at its
  // root like any single-owner desk.
  const crew = workspace.crew
  if (crew && alias === null) {
    return { ...base(fields, "this is a crew desk and no person names this session's own desk"), needed: true, unresolved_person: true }
  }

  let subtree
  try {
    subtree = path.resolve(personPrefix(deskRoot, alias))
  } catch {
    return { ...base(fields, "the person is not a valid desk name"), needed: true, unresolved_person: true }
  }
  fields.subtree = subtree
  if (!existsSync(subtree)) return base(fields, "this session's own desk does not exist yet")
  if (!isGitWorkTree(deskRoot, spawnGit)) {
    return base(fields, "the desk is not a Git repository, so a tidy could not be undone")
  }

  const record = readOrganizationRecord(subtree)
  if (tidied(record)) {
    return { ...base(fields, "already tidied"), applicable: true, tidy_version: record.tidy_version }
  }

  const findings = organizationFindings(deskRoot, {
    personPrefix: subtree,
    operatorNames: operatorNames(deskRoot),
    now,
  })
  const actionable = findings.filter((finding) => !REPORT_ONLY_CODES.has(finding.code))
  return {
    ...fields,
    applicable: true,
    reason: actionable.length === 0 ? "nothing to tidy" : "tidy needed",
    needed: actionable.length > 0,
    unresolved_person: false,
    tidy_version: null,
    findings,
  }
}

/**
 * Why tidying must wait, or null when it is safe now: Git is in the middle
 * of a merge, rebase, cherry-pick or revert in the desk repository.
 */
export function tidySafetyProblem(root, { spawnGit = spawnSync } = {}) {
  const result = run(spawnGit, "git", ["-C", root, "rev-parse", "--absolute-git-dir"])
  if (result.status !== 0) return "the desk is not a Git repository, so a tidy could not be undone"
  const gitDir = result.stdout.trim()
  for (const [marker, what] of IN_PROGRESS_MARKERS) {
    if (existsSync(path.join(gitDir, marker))) return `the desk repository is in the middle of ${what}`
  }
  return null
}

/**
 * Paths under `subtree` with uncommitted changes (staged, unstaged or
 * untracked; ignored files are left out), relative to `root` and redacted
 * like every doctor finding. Another session may be working there.
 */
export function uncommittedPaths(root, subtree, { spawnGit = spawnSync } = {}) {
  const top = run(spawnGit, "git", ["-C", root, "rev-parse", "--show-toplevel"])
  const status = run(spawnGit, "git", ["-C", root, "status", "--porcelain=v1", "-z", "--", subtree])
  if (top.status !== 0 || status.status !== 0) return []
  const toplevel = top.stdout.trim()
  // Git names the top level with its long spelling and forward slashes (`C:/Users/runneradmin/...`), so the desk is read back the same way: `realpathSync.native` also expands an 8.3 short name such as `RUNNER~1`, which plain `realpathSync` leaves alone, and a relative path between the two spellings would climb out of the desk.
  const realRoot = realpathSync.native(root)
  const entries = status.stdout.split("\0")
  const paths = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry.length < 4) continue
    paths.push(redactedRelPath(realRoot, path.join(toplevel, entry.slice(3))))
    // A rename or copy carries its source path as the next entry.
    if (entry[0] === "R" || entry[0] === "C") index += 1
  }
  return [...new Set(paths)].sort()
}

/** Writes the record under `subtree` and returns its path. */
export function writeOrganizationRecord(subtree, now = new Date()) {
  const file = path.join(subtree, ORGANIZATION_RECORD)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(organizationRecord(now), null, 2)}\n`)
  return file
}

// ── The `--write-record` gate (fix round, 2026-09-28; review fix round,
// 2026-09-28b) ──────────────────────────────────────────────────────────
//
// Step 7 of the printed procedure tells the agent to check, before it ever
// runs `--write-record`, that Git shows nothing left over under the tidy
// paths — the old and new path of every move and rename, and the files it
// fixed by hand — and that something is actually staged. A session that
// skips reading the steps — or reads them and skips running them — used to
// get the record written anyway, with no way to tell later that the checks
// never ran. `--write-record` now runs the same checks itself and refuses
// when they don't pass, so the record can never lag behind what the desk
// actually looks like.
//
// Review fix round, 2026-09-28b: the clean-tree check first shipped scoped
// to this session's *entire* desk subtree, so a correct, fully-checked tidy
// was refused whenever an untouched track held someone else's dirty or
// untracked file — exactly what step 7 itself says to leave alone. It now
// scopes to the top-level entries (a whole track, `_meta`, a loose file)
// this run staged something under. And the raw-`git mv` detector first
// shipped keyed off of any staged path under a track, which both flagged a
// track with pre-existing bad `track:` data on an unrelated, rename-free
// change, and missed archived cards and cards with no `track:` field at
// all. It now keys off of Git's own rename detection instead: a track is
// only ever a candidate when this run staged a rename that changed its
// top-level directory, `_archive/` (the one raw move the procedure itself
// makes, in steps 5 and 6) excepted.

function relSubtreeArg(root, subtree) {
  const rel = path.relative(root, subtree)
  return rel === "" ? "." : rel
}

// `--relative` names paths from `root`, which can be a subfolder of its repository, and `-z` leaves a name that starts with a space, or needs quoting, as it is.
// Null when Git can't say.
function stagedPaths(root, relSubtree, spawnGit) {
  const result = run(spawnGit, "git", ["-C", root, "diff", "--cached", "--relative", "-z", "--name-only", "--", relSubtree])
  if (result.status !== 0) return null
  return result.stdout.split("\0").filter((line) => line !== "")
}

// `staged` (paths relative to `root`) reduced to the one top-level entry
// each sits under, inside `subtree` — a whole track, `_meta`, or a loose
// file — as paths relative to `root`, ready to scope a Git command to. This
// is what step 7's own clean-tree check means by "the tidy paths": not this
// session's whole desk, and not each staged path individually, but every
// top-level thing the run touched. `staged` only ever holds paths Git itself
// already matched against the `-- relSubtree` pathspec `stagedPaths` ran
// with, so every one of them is already under `subtree` — there is nothing
// here left to guard against, and a real blob path can never resolve to
// `subtree` itself, so its first segment is never empty either. A fix whose
// redacted folder sits right in the desk is the exception: it names the
// whole desk.
function touchedTopLevelPaths(root, subtree, staged) {
  const relSubtree = relSubtreeArg(root, subtree)
  const names = new Set()
  for (const relFromRoot of staged) {
    const [top] = path.relative(subtree, path.resolve(root, relFromRoot)).split(path.sep)
    names.add(top)
  }
  return [...names].sort().map((name) => path.join(relSubtree, name))
}

function safeReaddirEntries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

// The `track:` field of `taskMd`'s frontmatter, or null when the file is
// missing, unreadable, unparsable, or has no string `track` field — every
// one of those is equally not a confirmed match to a given track name.
function taskTrackField(taskMd) {
  try {
    const data = parseFrontmatter(readFileSync(taskMd, "utf8")).data
    return typeof data?.track === "string" ? data.track : null
  } catch {
    return null
  }
}

// Every `task.md`, live or archived, under `trackDirAbs` — the same reach
// `track_update` itself has: `findTaskCards` in `tools/move.js` walks every
// subdirectory looking for `task.md`, `_archive/` included, and
// unconditionally rewrites `track:` on each one it finds. A directory this
// can't list contributes nothing rather than throwing.
function allTaskCards(trackDirAbs) {
  const found = []
  const walk = (dir) => {
    for (const entry of safeReaddirEntries(dir)) {
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name))
        continue
      }
      if (entry.name === "task.md") found.push(path.join(dir, entry.name))
    }
  }
  walk(trackDirAbs)
  return found
}

// The renames in `git diff --cached -M --name-status -z` output, as `{ from, to }`.
function stagedRenames(stdout) {
  const fields = stdout.split("\0")
  const renames = []
  for (let at = 0; at + 1 < fields.length;) {
    // A rename or a copy names two paths, every other change one.
    const paired = /^[RC]/u.test(fields[at])
    if (fields[at].startsWith("R")) renames.push({ from: fields[at + 1], to: fields[at + 2] })
    at += paired ? 3 : 2
  }
  return renames
}

// The new top-level directory of every staged rename (`-M`, so a `git mv`
// with unchanged or near-unchanged content still pairs up) whose top-level
// directory actually changed, `_archive/` destinations excepted — the
// procedure's one permitted raw move, steps 5 and 6 filing an emptied or
// stale track there. A rename that stays inside one track (a task moved by
// `task_update`, a loose file filed by hand) never shows a top-level change,
// so only an actual track-folder move is a candidate here, and a track this
// run never renamed is never one, however stale its own `track:` data is.
// Both sides of an `R` record are always under `subtree` already: run with
// the same `-- relSubtree` pathspec `stagedPaths` uses, Git only pairs a
// rename when both its old and new path match, and reports an unpaired side
// as a plain add or delete instead — never a rename crossing out of scope.
//
// With `since`, a commit, the committed renames after it count too, but only
// those of a track.md: a task that task_update moved between tracks and
// committed is not a renamed track.
function trackRenameTargets(root, subtree, relSubtree, since, spawnGit) {
  const result = run(spawnGit, "git", ["-C", root, "diff", "--cached", "--relative", "-z", "-M", "--name-status", ...(since === null ? [] : [since]), "--", relSubtree])
  if (result.status !== 0) return []
  const targets = new Set()
  for (const record of stagedRenames(result.stdout)) {
    if (since !== null && path.basename(record.to) !== "track.md") continue
    const [fromTop] = path.relative(subtree, path.resolve(root, record.from)).split(path.sep)
    const [toTop] = path.relative(subtree, path.resolve(root, record.to)).split(path.sep)
    if (!fromTop || !toTop || fromTop === toTop || toTop === "_archive") continue
    targets.add(toTop)
  }
  return [...targets].sort()
}

// Among the tracks this run's staged renames moved a folder into, the ones
// that now hold a task card — live or archived — whose `track:` field
// doesn't name the track exactly. Only `track_update` writes that field,
// unconditionally, on every card it finds under the destination, so a
// missing field is exactly as telling as a wrong one: either way, a genuine
// `track_update` would have left `track: <the new name>` behind, and a raw
// `git mv` leaves whatever the card already had, or nothing.
function renamedTracksWithoutTrackRename(root, subtree, relSubtree, since, spawnGit) {
  const mismatched = []
  for (const trackName of trackRenameTargets(root, subtree, relSubtree, since, spawnGit)) {
    const trackDir = path.join(subtree, trackName)
    if (!existsSync(path.join(trackDir, "track.md"))) continue
    const hasMismatch = allTaskCards(trackDir).some((taskMd) => taskTrackField(taskMd) !== trackName)
    if (hasMismatch) mismatched.push(trackName)
  }
  return mismatched
}

/**
 * Why `--write-record` must refuse right now, or null when step 7's own
 * checks pass and it may proceed:
 *   - nothing at all staged in this session's own desk, and nothing fixed by
 *     a commit since `--report` (`fixed`, from `goneFindings`) — there is no
 *     tidy to record. The card tools commit what they fix, so a tidy they did
 *     alone leaves nothing staged. Git can't tell which session made a commit,
 *     so another session's fix counts here, as its staged work does above;
 *   - an unstaged change to a tracked file, or an untracked file that is not
 *     ignored, under one of the top-level entries (a track, `_meta`, a loose
 *     file) this run staged something under, or under every one it fixed when nothing is staged, or on a path whose finding went without a commit (`uncommitted`) — the tidy stages everything it
 *     changes, so one left over there means either a skipped step or this
 *     run's own work still sitting unstaged, and an untouched track's mess
 *     is someone else's, left alone as step 7 says to;
 *   - a track this run's own staged renames moved a folder into, now holding
 *     a task card whose `track:` field doesn't name it — a raw `git mv` of a
 *     track folder instead of `track_update`.
 */
export function writeRecordProblem(root, subtree, { spawnGit = spawnSync, fixed = [], uncommitted = [] } = {}) {
  const relSubtree = relSubtreeArg(root, subtree)
  const staged = stagedPaths(root, relSubtree, spawnGit)
  if (staged === null) return "Git couldn't list what is staged in this session's own desk, so the tidy's own step 7 checks could not run. Run --write-record again."
  if (staged.length === 0 && fixed.length === 0) {
    return "the tidy's own step 7 checks did not pass: nothing is staged in this session's own desk, and no commit since --report fixed anything it listed, so there is no tidy to record."
  }
  const unfinished = (paths) => hasUnstagedWork(root, touchedTopLevelPaths(root, subtree, paths), spawnGit)
  // One fix with nothing left over beside it is enough: another may be another session's, which is still working there.
  if (staged.length > 0 ? unfinished(staged) : fixed.every((fix) => unfinished([fix.path])) || (uncommitted.length > 0 && hasUnstagedWork(root, uncommitted, spawnGit))) {
    return "the tidy's own step 7 checks did not pass: this session's own desk still has an unstaged change to a tracked file, or an untracked file that is not ignored, under something this run touched. Stage exactly what the tidy changed (never a folder, a pattern or -A), or run --defer if it isn't the tidy's own work, then run --write-record again."
  }
  const since = [null, ...fixed.slice(0, 1).map((fix) => fix.since)]
  const bypassed = [...new Set(since.flatMap((commit) => renamedTracksWithoutTrackRename(root, subtree, relSubtree, commit, spawnGit)))]
  if (bypassed.length > 0) {
    const plural = bypassed.length === 1
    return `the tidy's own step 7 checks did not pass: ${bypassed.join(", ")} ${plural ? "has" : "have"} a task card whose track: field doesn't name it — only track_update keeps that in sync, so this looks like a track folder moved by a raw git mv. Fix the field (or redo the move with track_update) and run --write-record again.`
  }
  return null
}

function describe(root, person) {
  if (root === null) return "no desk"
  return `${root}${person === null ? "" : ` as ${person}`}`
}

// Why the tidy cannot run this session, or null when it can: `line` is what
// the agent says instead of the Announce line, and `reason` what Detect prints
// (none where Detect does not fire).
function stopReason(status, spawnGit) {
  if (status.unresolved_person) {
    return { reason: "no person in this crew workspace's roster matches this session", line: "I couldn't tell which desk in this crew workspace is mine, so I left every desk as it is." }
  }
  if (status.mismatch === "person" && status.resolved.person === null) {
    return { reason: "the Desk tools' person does not match this session's identity", line: `I left my desk untidied: the Desk tools name ${status.person} as this session's person, but I couldn't resolve this session's identity to a person in the crew registry.` }
  }
  if (status.mismatch) {
    return { reason: status.resolved.root === null ? "the tidy found no desk from this folder" : "the Desk tools and the tidy resolve different desks", line: `I left my desk untidied: the Desk tools use ${describe(status.root, status.person)}, but the tidy found ${describe(status.resolved.root, status.resolved.person)}.` }
  }
  if (!status.applicable) return { line: `I left my desk untidied: ${status.reason}.` }
  const problem = tidySafetyProblem(status.root, { spawnGit })
  if (problem !== null) return { reason: problem, line: `I left my desk untidied for now because ${problem}; I'll tidy it in a later session.` }
  return null
}

// ── The hold, in the desk repository's Git folder ────────────────────────

function gitCommonDir(root, spawnGit) {
  const result = run(spawnGit, "git", ["-C", root, "rev-parse", "--git-common-dir"])
  return result.status === 0 && hasText(result.stdout) ? path.resolve(root, result.stdout.trim()) : null
}

function readJson(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function removeFile(file) {
  try {
    unlinkSync(file)
  } catch {
    // Already gone.
  }
}

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16)

// What a deferral waits on: the desk's latest commit and the uncommitted paths in this session's own desk.
function deferFingerprint(status, spawnGit) {
  const head = run(spawnGit, "git", ["-C", status.root, "rev-parse", "HEAD"])
  return digest([head.stdout.trim(), uncommittedPaths(status.root, status.subtree, { spawnGit })])
}

/**
 * The reason a person deferred the tidy, or null when nobody did or the desk
 * has changed since.
 */
export function heldReason(status, { spawnGit = spawnSync, now = Date.now() } = {}) {
  const gitDir = gitCommonDir(status.root, spawnGit)
  if (gitDir === null) return null
  const hold = readJson(path.join(gitDir, HOLD_FILE))
  if (hold === null || typeof hold.held_at !== "number" || !hasText(hold.reason)) return null
  if (now - hold.held_at < 0 || now - hold.held_at >= HOLD_MAX_MS) return null
  return hold.fingerprint === deferFingerprint(status, spawnGit) ? hold.reason.trim() : null
}

// ── What the report listed, in the same folder ───────────────────────────

// Only a redacted path needs the handle to tell two folders apart, and a handle can change when Desk couldn't save its key.
const sameFinding = (a, b) => a.code === b.code && a.path === b.path && (a.handle === b.handle || !a.path.includes(REDACTED_SEGMENT))

function readReported(gitDir, key) {
  const listed = readJson(path.join(gitDir, REPORTED_FILE))?.[key]
  return Array.isArray(listed) ? listed.filter((finding) => hasText(finding?.code) && hasText(finding.path) && hasText(finding.since)) : []
}

// Adds to what an earlier report listed, so a tidy cut off halfway still counts in the session that finishes it. Paths are redacted already.
function keepReported(gitDir, key, findings, since) {
  const file = path.join(gitDir, REPORTED_FILE)
  const earlier = readReported(gitDir, key)
  const added = findings
    .filter((finding) => !REPORT_ONLY_CODES.has(finding.code) && !earlier.some((known) => sameFinding(known, finding)))
    .map(({ code, path: at, handle }) => ({ code, path: at, handle, since }))
  writeFileSync(file, `${JSON.stringify({ ...readJson(file), [key]: [...earlier, ...added] }, null, 2)}\n`)
}

// The listed findings that are gone: `fixed`, as `{ path, since }`, when a commit has changed the path since the finding was listed, and
// otherwise `uncommitted`, the path alone. An untracked file moved by hand leaves no commit, so it never counts as fixed.
function goneFindings(root, listed, current, spawnGit) {
  const gone = { fixed: [], uncommitted: [] }
  for (const finding of listed) {
    if (current.some((now) => sameFinding(finding, now))) continue
    // Git can't look up a redacted name, so the folder that holds it stands in.
    const at = finding.path.split(REDACTED_SEGMENT)[0] || "."
    const changed = run(spawnGit, "git", ["-C", root, "diff", "--name-only", finding.since, "HEAD", "--", at])
    if (changed.status === 0 && changed.stdout !== "") gone.fixed.push({ path: at, since: finding.since })
    else gone.uncommitted.push(at)
  }
  return gone
}

function forgetReported(gitDir, key) {
  const file = path.join(gitDir, REPORTED_FILE)
  const { [key]: _, ...others } = readJson(file) ?? {}
  if (Object.keys(others).length === 0) removeFile(file)
  else writeFileSync(file, `${JSON.stringify(others, null, 2)}\n`)
}

function reportText(status, dirty) {
  const lines = [
    `Desk tools: ${describe(status.root, status.person)}`,
    `This script: ${describe(status.resolved.root, status.resolved.person)}`,
    `This session's own desk: ${status.subtree}`,
    `Organization findings in it: ${status.findings.length}`,
  ]
  for (const finding of status.findings) {
    const note = REPORT_ONLY_CODES.has(finding.code) ? " (reported only; the tidy leaves it alone)" : ""
    const handle = finding.handle === undefined ? "" : ` (handle ${finding.handle})`
    lines.push(`  ${finding.code}: ${finding.path}${handle} — ${finding.hint}${note}`)
  }
  lines.push(`Uncommitted changes in it: ${dirty.length}`)
  for (const entry of dirty) lines.push(`  ${entry}`)
  return `${lines.join("\n")}\n`
}

const FLAGS = {
  detect: { type: "boolean", description: "Exit 0 when the tidy is needed and not held, 1 otherwise; print `held: <reason>` when it is held." },
  report: { type: "boolean", description: "Print the report and exit 0 when the tidy can run now; otherwise print the one line to say instead and exit 1." },
  "write-record": { type: "boolean", description: "Write _meta/organization.json in this session's own desk once step 7's own checks pass, then release any hold." },
  defer: { type: "string", placeholder: "<reason>", description: "A person said not now: hold the tidy until the desk's latest commit or its uncommitted paths change." },
  "refresh-identity": { type: "boolean", description: "Look the `gh` identity up and cache it (needs --root; Detect starts this in the background)." },
  root: { type: "string", description: "The Desk tools' own root, from desk_status." },
  person: { type: "string", description: "The Desk tools' own person, from desk_status." },
}
const MODES = ["detect", "report", "write-record", "defer", "refresh-identity"]

const usageError = (code, problem, fix) => new AxError({ code, exit: 2, thing: "tidy-status", problem, fix })

/**
 * The `scripts/tidy-status.js` command line. Modes:
 *   (none)              print tidyStatus as JSON; exit 0
 *   --detect            exit 0 when the tidy is needed and not held, 1
 *                       otherwise; print `held: <reason>` when it is held
 *   --report            print the report and exit 0 when the tidy can run
 *                       now; otherwise print
 *                       the one line to say instead and exit 1
 *   --write-record      refuse (see `writeRecordProblem`) unless step 7's own
 *                       checks pass; otherwise write _meta/organization.json
 *                       in this session's own desk, then release any hold
 *   --defer <reason>    a person said not now: hold the tidy until the desk's latest commit or its
 *                       uncommitted paths change
 *   --refresh-identity  look the `gh` identity up and cache it (Detect starts
 *                       this in the background)
 * `--root <path>` and `--person <alias>` are the Desk tools' own root and
 * person, from `desk_status`.
 */
export async function runTidyStatusCli({ argv, env, io, ...deps }) {
  let code = 1
  let lines = ""
  const cli = defineCli({
    name: "tidy-status",
    about: ["Reports or records the one-time tidy for this session's own desk; the 02-tidy-desk migration runs it."],
    command: defineCommand({
      name: "tidy-status",
      summary: "Print the tidy's status as JSON, or take the one step a mode flag names.",
      effect: "private",
      output: "the status JSON, or the one step's lines",
      flags: FLAGS,
      text: ({ lines }) => lines,
      run: (input) => {
        const args = { mode: MODES.find((mode) => input[mode] !== undefined) ?? "json", root: input.root, person: input.person, reason: input.defer }
        if (args.mode === "defer" && !hasText(args.reason)) throw usageError("defer-reason", "--defer needs a one-line reason", "tidy-status --defer <reason>")
        if (args.mode === "refresh-identity" && !hasText(args.root)) throw usageError("refresh-root", "--refresh-identity needs --root", "tidy-status --refresh-identity --root <root>")
        code = runTidy({ args, env, io: { stdout: { write: (text) => { lines += text } } }, ...deps })
        return { lines }
      },
    }),
  })
  // A step that prints nothing (a detect that exits 1) stays silent; the kit would end it with an empty line.
  const stdout = { write: (text) => (lines === "" && text === "\n" ? true : io.stdout.write(text)) }
  const kit = await runCli(cli, argv, { stdin: process.stdin, stdout, stderr: io.stderr }, { env })
  return kit === 0 ? code : kit
}

function runTidy({
  args,
  env,
  io,
  cwd,
  homeDir,
  now,
  spawnGit = spawnSync,
  spawnGh = spawnSync,
  spawnBackground = spawnChild,
  installGuard = installCardGuard,
}) {
  const clock = now ?? Date.now()

  if (args.mode === "refresh-identity") {
    ghIdentity(path.resolve(args.root), { env, spawnGh, homeDir, now: clock, clock: now === undefined ? Date.now : undefined, timeout: BACKGROUND_IDENTITY_TIMEOUT_MS })
    return 0
  }

  const status = tidyStatus({ root: args.root, person: args.person, env, cwd, homeDir, now, spawnGit, spawnGh, spawnBackground: args.mode === "detect" ? spawnBackground : undefined })

  if (args.mode === "detect") {
    if (!status.needed) return 1
    const held = stopReason(status, spawnGit)?.reason ?? heldReason(status, { spawnGit, now: clock })
    if (held === null) return 0
    io.stdout.write(`held: ${held}\n`)
    return 1
  }

  if (args.mode === "json") {
    io.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
    return 0
  }

  const stop = stopReason(status, spawnGit)
  if (stop !== null) {
    io.stdout.write(`${stop.line}\n`)
    return 1
  }

  const gitDir = gitCommonDir(status.root, spawnGit)
  const own = relSubtreeArg(status.root, status.subtree)

  // The tidy ends in a hand commit of the cards it moved; the desk's own pre-commit hook (prints a note on a hand commit that edits a card) is installed with it.
  // Best effort: a failure to install never stops the tidy, and the boot names it.
  installGuard(status.root, { spawnGit })

  if (args.mode === "report") {
    removeFile(path.join(gitDir, HOLD_FILE))
    keepReported(gitDir, own, status.findings, run(spawnGit, "git", ["-C", status.root, "rev-parse", "--verify", "HEAD"]).stdout?.trim())
    io.stdout.write(reportText(status, uncommittedPaths(status.root, status.subtree, { spawnGit })))
    return 0
  }

  if (args.mode === "defer") {
    const reason = args.reason.replace(/[\x00-\x1f\x7f]+/gu, " ").trim()
    writeFileSync(path.join(gitDir, HOLD_FILE), `${JSON.stringify({ reason, fingerprint: deferFingerprint(status, spawnGit), held_at: clock }, null, 2)}\n`)
    io.stdout.write(`The tidy is on hold: ${reason}. Session start names it until this desk's latest commit or its uncommitted changes differ, and then the tidy runs again.\n`)
    return 0
  }

  // Recorded already, such as by a run whose answer was lost: there is nothing left to check.
  if (status.tidy_version !== null) {
    io.stdout.write(`${path.relative(status.root, path.join(status.subtree, ORGANIZATION_RECORD))}\n`)
    return 0
  }

  const gone = goneFindings(status.root, readReported(gitDir, own), status.findings, spawnGit)
  const problem = writeRecordProblem(status.root, status.subtree, { spawnGit, ...gone })
  if (problem !== null) {
    io.stdout.write(`${problem}\n`)
    return 1
  }

  const file = writeOrganizationRecord(status.subtree, now === undefined ? undefined : new Date(now))
  removeFile(path.join(gitDir, HOLD_FILE))
  forgetReported(gitDir, own)
  io.stdout.write(`${path.relative(status.root, file)}\n`)
  return 0
}

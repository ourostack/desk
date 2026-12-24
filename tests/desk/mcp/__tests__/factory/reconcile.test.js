// `factory reconcile`: a fixture desk with dated commits, a fixture factory state folder and a fixture store, all
// under a temp folder. Every desk, card and session here is synthetic.

import { after, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { OWN_ACTIVITY_SPANS, jobId, normalizeRemote, taskCommitRule } from "../../../../../plugins/desk/mcp/src/factory/binding.js"
import { BINDING_RULES_VERSION, BINDING_VERSION, ORPHAN_HUNG_STRIKES } from "../../../../../plugins/desk/mcp/src/factory/derive-run.js"
import { ownVersion } from "../../../../../plugins/desk/mcp/src/factory/local-status.js"
import { factoryStateRoot, markDelivered, quarantine, setConsent, writeLocalFacts, writeStatus } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { deskTimingKept, deskVisibilityOf } from "../../../../../plugins/desk/mcp/src/factory/desk-visibility.js"
import { keyedJobId, publishedFileName, serializePublished, toPublished } from "../../../../../plugins/desk/mcp/src/factory/publish.js"
import { RECONCILE_REASONS } from "../../../../../plugins/desk/mcp/src/factory/reconcile-reasons.js"
import { reconcile as reconcileOnce } from "../../../../../plugins/desk/mcp/src/factory/reconcile.js"
import { main, runReconcileCommand, SUPPORTED_COMMANDS } from "../../../../../plugins/desk/mcp/scripts/factory.js"
import { SENTINEL, STORE, recent, scratch } from "./_session_helpers.js"
import { NO_SHEBANG_SCRIPTS } from "../_platform.js"

const GOLDEN = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/local-golden.json", import.meta.url)), "utf8"))
const SINCE = "2026-09-25T00:00:00.000Z"
const UNTIL = "2026-09-26T00:00:00.000Z"
const OTHER = "acme/other"
const sessionId = (n) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
const blob = (n) => n.toString(16).padStart(40, "0")

function git(desk, args, date = "2026-09-20T00:00:00Z") {
  return execFileSync("git", ["-C", desk, "-c", "user.email=t@example.test", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, stdio: ["ignore", "pipe", "pipe"],
  })
}

function cardText({ status = "processing", updated = "2026-09-20T00:00:00.000Z", title = "Synthetic", created = "2026-09-20T00:00:00.000Z" } = {}) {
  return `---\ntitle: ${title}\nstatus: ${status}\n${created === null ? "" : `created: ${created}\n`}updated: ${updated}\n---\n\nBody ${SENTINEL}\n`
}

// A desk that is its own Git repository, with a `commit(date, files, message)` that writes files (null deletes) and commits at `date`.
async function makeDesk(desk, { remote = null } = {}) {
  git(desk, ["init", "-q", "-b", "main"])
  if (remote !== null) git(desk, ["remote", "add", "origin", remote])
  return {
    write(files) {
      for (const [file, content] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(desk, file)), { recursive: true })
        writeFileSync(path.join(desk, file), content)
      }
    },
    commit(date, files, message = "work") {
      this.write(files)
      git(desk, ["add", "-A"])
      git(desk, ["commit", "-q", "-m", message], date)
    },
    mv(date, from, to, edits = {}) {
      mkdirSync(path.dirname(path.join(desk, to)), { recursive: true })
      git(desk, ["mv", from, to])
      this.write(edits)
      git(desk, ["add", "-A"])
      git(desk, ["commit", "-q", "-m", "move"], date)
    },
  }
}

// Every reason any test here sees; the last test checks the whole vocabulary was reached.
const REACHED = new Set()
// The visibility cache entries below were checked on the 25th; "now" is that evening, so they are fresh (a cached answer lasts 7 days).
const NOW = "2026-09-25T12:00:00.000Z"
function reconcile(options) {
  const result = reconcileOnce({ now: () => NOW, ...options })
  for (const item of result.mismatches ?? []) REACHED.add(item.reason)
  return result
}

const deskRemote = (desk, remote) => remote ?? `local:${desk}`
const jobOf = (desk, track, slug, remote = null) => jobId({ deskRemote: deskRemote(desk, remote), personPrefix: "", track, slug })

// One bound session: local facts in the outbox, a marker, a log and the delivery state.
async function addSession({ base, desk, env }, n, track, slug, options = {}) {
  const {
    store = STORE, markerStore = STORE, host = "claude-code", receipt = BINDING_VERSION, delivered = true, held = null, log = true, remote = null, marker = true, status = "processing", markerOptions = {},
    agents = null, segments = null, span = null, noJobs = false, created = "2026-09-20T00:00:00.000Z", alsoJobs = [], boundBy, ownActivity, focusDisagrees = false, receiptFields = {},
  } = options
  const id = sessionId(n)
  const name = `${host}-${id}.json`
  const facts = structuredClone(GOLDEN)
  facts.session.id = id
  facts.session.host = host
  const job = jobOf(desk, track, slug, remote)
  facts.jobs = [{ job, basis: ["desk_tool"], task_created_at: created, transitions: [], observed: { status, at: null }, ...(agents === null ? {} : { agents }), ...(segments === null ? {} : { segments }) }]
  for (const other of alsoJobs) facts.jobs.push({ job: jobOf(desk, track, other.slug, remote), basis: ["desk_tool"], task_created_at: created, transitions: [], observed: { status, at: null }, agents: other.agents, segments: other.segments })
  if (noJobs) facts.jobs = []
  if (span !== null) Object.assign(facts.session, span)
  const root = await factoryStateRoot(env)
  if (!(await readConsent(env)).stores[store]) await setConsent(env, { store, contribute: true })
  const written = await writeLocalFacts(env, store, facts)
  assert.equal(written.written, true, JSON.stringify(written.errors))
  const slugOf = store.replace("/", "__")
  if (delivered) await markDelivered(env, store, { name, publishedBlobSha: blob(n) })
  if (held !== null) await quarantine(env, store, name, held)
  // `boundBy`: "focus", "inferred", "none" (a receipt that binds no worker 0 here) or left out (no `bound_by` at all).
  const receiptJob = {
    ...(boundBy === undefined ? {} : { bound_by: boundBy === "none" ? {} : { [job]: boundBy } }),
    ...(ownActivity === undefined ? {} : { own_activity: ownActivity, desk_root: desk }),
    ...(focusDisagrees ? { focus_disagrees: [job] } : {}),
    ...receiptFields,
  }
  if (receipt !== null) await writeStatus(env, { derivations: { [name]: { store, checked_route: store, marker: "m", binding_version: receipt, ...receiptJob, size: 1, mtime: 1, ino: 1, dev: 1 } } })
  const logPath = path.join(base, "logs", `${n}.jsonl`)
  if (log) {
    await mkdir(path.dirname(logPath), { recursive: true })
    await writeFile(logPath, `${SENTINEL}\n`)
  }
  if (marker) {
    await writeMarker(root, { name, host, id, desk, logPath, store: markerStore, ...markerOptions })
  }
  return { name, slug: slugOf }
}

async function readConsent(env) {
  const { readConsent: read } = await import("../../../../../plugins/desk/mcp/src/factory/outbox.js")
  return read(env)
}

// `updatedAt` is recent by default because a marker over 30 days old by the real clock says nothing about its route.
async function writeMarker(root, { name, host, id, desk, logPath, store, deskRoot = desk, endedAt = "2026-09-25T09:30:00.000Z", updatedAt = recent(), routing = true }) {
  await mkdir(path.join(root, "markers"), { recursive: true })
  await writeFile(path.join(root, "markers", name), JSON.stringify({
    schema_version: 1, host, session_id: id, log_path: logPath, cwd: desk, desk_root: deskRoot, end_reason: null,
    ended_at: endedAt, plugins: [{ name: "desk", version: "1.0.0" }], updated_at: updatedAt,
    ...(routing ? { routing: { store, source: "default", warnings: [] } } : {}),
  }))
}

// The standard desk: one seed commit, then dated work on 2026-09-25.
async function standardDesk(desk, slugs, options = {}) {
  const repo = await makeDesk(desk, options)
  const files = {}
  for (const [track, slug, options] of slugs) files[`${track}/${slug}/task.md`] = cardText(options)
  repo.commit("2026-09-20T00:00:00Z", files, "seed")
  return repo
}

// A measure that may lack a value: `{ state, value }`, with `value` only when measured. Totals add `of` and `not_recorded`.
const got = (value, population = {}) => ({ state: "measured", value, ...population })
const NOT_RECORDED = { state: "not_recorded" }
const NOT_RECORDED_OF = (sessionsNotRecorded) => ({ state: "not_recorded", sessions: 0, sessions_not_recorded: sessionsNotRecorded })
// A desk on GitHub whose visibility the factory has checked as private keeps job timing; any other desk withholds it.
const REMOTE = "https://github.com/acme/desk.git"
async function setVisibility(env, visibility, checkedAt = "2026-09-25T00:00:00.000Z") {
  const root = await factoryStateRoot(env)
  await writeFile(path.join(root, "visibility.json"), JSON.stringify({ "acme/desk": { visibility, checked_at: checkedAt } }))
}

const mismatchOf = (result, slug) => result.mismatches.filter((item) => item.slug === slug)
const reasonsOf = (result, slug) => mismatchOf(result, slug).map((item) => item.reason)

test("the reason list is the sixteen codes, once each, in pipeline order", () => {
  assert.equal(RECONCILE_REASONS.length, 16)
  assert.equal(new Set(RECONCILE_REASONS).size, 16)
  assert.deepEqual([...RECONCILE_REASONS], ["not_bound", "not_opted_in", "route_changed", "held", "log_missing", "stale_binding", "receipt_too_old", "own_activity_cut", "focus_disagrees", "not_delivered", "quarantined", "pr_open", "card_missing", "invalid_status", "status_unobserved", "store_only"])
  assert.ok(SUPPORTED_COMMANDS.includes("reconcile"))
})

test("a real commit with a bound, delivered session is no mismatch; every other class gets its reason", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, [
    ["t", "matched"], ["t", "nomarker"], ["t", "tidy"], ["t", "old-name"], ["t", "m1"], ["t", "m2"], ["t", "m3"], ["t", "m4"],
    ["t", "stale"], ["t", "routed"], ["t", "quar"], ["t", "undelivered"], ["t", "logless"], ["t", "badstatus", { status: "active" }],
    ["t", "badboth", { status: "Needs Rest" }], ["t", "noreceipt"], ["t", "quarbare"], ["t", "twosess"], ["t", "okplus"], ["t", "noroute"], ["t", "nodeskroot"], ["t", "rn-old"],
  ])
  repo.write({ "t/rn-old/doc.md": "A long enough document that a small edit keeps it recognizable as the same file.\n".repeat(20) })
  git(desk, ["add", "-A"])
  git(desk, ["commit", "-q", "-m", "doc"], "2026-09-20T00:00:00Z")
  const day = (hour) => `2026-09-25T${hour}:00:00Z`
  repo.commit(day("10"), { "t/matched/work.md": "real\n" })
  repo.commit(day("11"), { "t/nomarker/work.md": "real\n" })
  repo.commit(day("12"), { "t/tidy/task.md": cardText({ updated: "2026-09-25T12:00:00.000Z" }) }, "tidy")
  repo.mv(day("13"), "t/old-name", "t/new-name")
  repo.commit(day("14"), Object.fromEntries(["m1", "m2", "m3", "m4"].map((slug) => [`t/${slug}/work.md`, "swept\n"])), "sweep")
  for (const slug of ["stale", "routed", "quar", "undelivered", "logless", "badstatus", "badboth", "noreceipt", "quarbare", "twosess", "okplus", "noroute", "nodeskroot"]) repo.commit(day("15"), { [`t/${slug}/work.md`]: "real\n" })
  repo.mv(day("16"), "t/rn-old", "t/rn-new", { "t/rn-new/doc.md": `${"A long enough document that a small edit keeps it recognizable as the same file.\n".repeat(20)}one more line\n` })

  await addSession(context, 1, "t", "matched")
  await addSession(context, 2, "t", "stale", { receipt: 3 })
  await addSession(context, 3, "t", "routed", { store: OTHER })
  await addSession(context, 4, "t", "quar", { held: "implausible_session_span" })
  await addSession(context, 5, "t", "undelivered", { delivered: false })
  await addSession(context, 6, "t", "logless", { log: false })
  await addSession(context, 7, "t", "badstatus", { status: "processing" })
  await addSession(context, 8, "t", "badboth", { receipt: 3 })
  await addSession(context, 9, "t", "noreceipt", { receipt: null })
  const quarbare = await addSession(context, 10, "t", "quarbare", { held: "x" })
  const root = await factoryStateRoot(env)
  await writeFile(path.join(root, "quarantine", quarbare.slug, quarbare.name), JSON.stringify({ reason: "NOT A CODE!" }))
  await addSession(context, 11, "t", "twosess", { receipt: 3 })
  await addSession(context, 12, "t", "twosess", { delivered: false })
  await addSession(context, 13, "t", "twosess", { receipt: 3 })
  await addSession(context, 14, "t", "okplus", { receipt: 3 })
  await addSession(context, 15, "t", "okplus")
  await addSession(context, 16, "t", "noroute", { markerOptions: { routing: false, endedAt: null } })
  await addSession(context, 17, "t", "nodeskroot", { markerOptions: { deskRoot: null } })
  // Outbox files this report must read past: a session before the window, and entries that bind no valid job.
  const earlier = structuredClone(GOLDEN)
  earlier.session.id = sessionId(20)
  earlier.session.started_at = "2026-09-10T08:00:00.000Z"
  earlier.session.derived_through = "2026-09-10T09:00:00.000Z"
  earlier.jobs = [{ job: jobOf(desk, "t", "tidy") }, { job: "not-a-job" }, 7]
  await writeFile(path.join(root, "outbox", "ourostack__factory", `claude-code-${sessionId(20)}.json`), JSON.stringify(earlier))
  // A marker for some other desk, which is not this desk's.
  await writeMarker(root, { name: `claude-code-${sessionId(21)}.json`, host: "claude-code", id: sessionId(21), desk, logPath: "/x", store: STORE, deskRoot: "/nonexistent/other/desk" })

  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, undefined)
  assert.deepEqual(reasonsOf(result, "matched"), [])
  assert.deepEqual(reasonsOf(result, "nomarker"), ["not_bound"])
  assert.equal(mismatchOf(result, "nomarker")[0].detail, "unbound_markers_0")
  assert.deepEqual(reasonsOf(result, "tidy"), [], "a card-only edit is housekeeping, not a mismatch")
  assert.deepEqual(reasonsOf(result, "new-name"), [], "a pure rename is housekeeping, and the old path folds into the renamed task")
  assert.deepEqual(reasonsOf(result, "old-name"), [])
  assert.deepEqual(reasonsOf(result, "rn-old"), [])
  for (const slug of ["m1", "m2", "m3", "m4"]) assert.deepEqual(reasonsOf(result, slug), [], "a mass commit counts for no task")
  assert.deepEqual(reasonsOf(result, "stale"), ["stale_binding"])
  assert.equal(mismatchOf(result, "stale")[0].detail, "binding_version_3")
  assert.deepEqual(reasonsOf(result, "routed"), ["route_changed"])
  assert.deepEqual(reasonsOf(result, "quar"), ["quarantined"])
  assert.equal(mismatchOf(result, "quar")[0].detail, "refused_implausible_session_span")
  assert.deepEqual(reasonsOf(result, "undelivered"), ["not_delivered"])
  assert.deepEqual(reasonsOf(result, "logless"), ["log_missing"])
  assert.deepEqual(reasonsOf(result, "badstatus"), ["invalid_status"], "an invalid status is a mismatch even when everything else matches")
  assert.deepEqual(reasonsOf(result, "badboth"), ["stale_binding", "invalid_status"], "an invalid status is reported beside any other reason")
  assert.equal(mismatchOf(result, "noreceipt")[0].detail, "binding_version_none")
  assert.deepEqual(reasonsOf(result, "quarbare"), ["quarantined"])
  assert.equal(mismatchOf(result, "quarbare")[0].detail, "refused_other", "a reason that is not a known refusal code is printed as other")
  assert.deepEqual(mismatchOf(result, "twosess").map((item) => item.reason), ["not_delivered"], "the session furthest along the pipeline explains the task")
  assert.deepEqual(reasonsOf(result, "okplus"), [], "one good session is enough")
  assert.deepEqual(reasonsOf(result, "noroute"), [], "a marker with no recorded route routes where the desk does")
  assert.deepEqual(reasonsOf(result, "nodeskroot"), ["held"])
  assert.equal(mismatchOf(result, "nodeskroot")[0].detail, "no_desk_root")
  assert.deepEqual(reasonsOf(result, "rn-new"), ["not_bound"], "a renamed folder with a real edit is real work, and its job is the birth path's")
  assert.equal(result.tasks.find((task) => task.slug === "rn-new").job, jobOf(desk, "t", "rn-old"))
  assert.equal(result.counts.tasks, result.tasks.length)
  assert.equal(result.counts.mismatched, result.mismatches.length)
  assert.equal(result.counts.matched, result.tasks.filter((task) => !result.mismatches.some((item) => item.slug === task.slug)).length)
  assert.equal(result.counts.by_reason.mechanical_only, undefined)
  assert.deepEqual(result.housekeeping_cards, ["m1", "m2", "m3", "m4", "new-name", "tidy"].map((slug) => ({ track: "t", slug })), "cards touched only by housekeeping are listed apart from the tasks")
  for (const slug of ["tidy", "new-name", "m1", "m2", "m3", "m4"]) assert.ok(!result.tasks.some((task) => task.slug === slug), `${slug} has no real work`)
  assert.ok(result.tasks.find((task) => task.slug === "matched").activity.some((item) => item.kind === "commit" && item.class === "real"))
  assert.ok(result.tasks.find((task) => task.slug === "matched").activity.some((item) => item.kind === "session"))
  assert.equal(result.desk.person, null)
  assert.deepEqual(result.window, { since: SINCE, until: UNTIL })
  for (const item of result.mismatches) assert.ok(RECONCILE_REASONS.includes(item.reason))
}))

test("an open intake pull request is pr_open, and the store having the job clears it", () => scratch(async (context) => {
  const { desk, env, base } = context
  const repo = await standardDesk(desk, [["t", "open"], ["t", "merged"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/open/work.md": "x\n", "t/merged/work.md": "x\n" })
  await addSession(context, 1, "t", "open")
  await writeStatus(env, { last_flush: { [STORE]: { at: "2026-09-25T10:00:00.000Z", result: "delivered_pr_open", pr: 7 } } })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(reasonsOf(result, "open"), ["pr_open"])
  assert.equal(mismatchOf(result, "open")[0].detail, "pr_7_unchecked", "without --store the open pull request is not checked against the store")
  const checked = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: path.join(base, "store"), env })
  assert.equal(mismatchOf(checked, "open")[0].detail, "pr_7", "with --store it is")
  await writeStatus(env, { last_flush: { [STORE]: { at: "2026-09-25T10:00:00.000Z", result: "delivered_pr_open" } } })
  assert.equal(mismatchOf(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env }), "open")[0].detail, "pr_open")
  assert.ok(base)
}))

test("a marker routed to a store with no consent is not_opted_in, and a store-less desk declaration is held", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, [["t", "nope"], ["t", "decl"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/nope/work.md": "x\n", "t/decl/work.md": "x\n" })
  const root = await factoryStateRoot(env)
  const logPath = path.join(desk, "..", "log.jsonl")
  await writeFile(logPath, SENTINEL)
  await writeMarker(root, { name: `claude-code-${sessionId(1)}.json`, host: "claude-code", id: sessionId(1), desk, logPath, store: "acme/unconsented" })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(reasonsOf(result, "nope"), ["not_bound"])
  assert.deepEqual(result.unbound_markers, [{ session: `claude-code-${sessionId(1)}`, reason: "not_opted_in", detail: "store_without_consent" }])
  await writeFile(path.join(root, "markers", `claude-code-${sessionId(1)}.json`), JSON.stringify({
    schema_version: 1, host: "claude-code", session_id: sessionId(1), log_path: logPath, cwd: desk, desk_root: desk, end_reason: null,
    ended_at: "2026-09-25T09:30:00.000Z", plugins: [{ name: "desk", version: "1.0.0" }], updated_at: "2026-09-25T09:30:00.000Z",
    routing: { store: null, source: "invalid_declaration", warnings: [] },
  }))
  const declared = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.equal(mismatchOf(declared, "decl")[0].reason, "not_bound")
  assert.deepEqual(declared.unbound_markers, [{ session: `claude-code-${sessionId(1)}`, reason: "held", detail: "store_unresolved" }])
}))

test("a default-routed Codex marker nothing proves is held as route_unverified; a Claude marker for the desk releases it", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, [["t", "codex"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/codex/work.md": "x\n" })
  await setConsent(env, { store: STORE, contribute: true })
  const root = await factoryStateRoot(env)
  const logPath = path.join(desk, "..", "rollout.jsonl")
  await writeFile(logPath, SENTINEL)
  await writeMarker(root, { name: `codex-cli-${sessionId(2)}.json`, host: "codex-cli", id: sessionId(2), desk, logPath, store: STORE })
  const held = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(mismatchOf(held, "codex").map(({ reason, detail }) => ({ reason, detail })), [{ reason: "not_bound", detail: "unbound_markers_1" }], "an unbound marker is never blamed on the task")
  assert.deepEqual(held.unbound_markers, [{ session: `codex-cli-${sessionId(2)}`, reason: "held", detail: "route_unverified" }])
  await writeMarker(root, { name: `claude-code-${sessionId(3)}.json`, host: "claude-code", id: sessionId(3), desk, logPath, store: STORE })
  const released = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(reasonsOf(released, "codex"), ["not_bound"], "no bound session, and neither marker has a problem")
  assert.equal(mismatchOf(released, "codex")[0].detail, "unbound_markers_2")
  assert.deepEqual(released.unbound_markers.map((item) => item.reason), [null, null])
  assert.deepEqual(released.unbound_markers.map((item) => item.detail), ["marker_not_bound", "marker_not_bound"])
}))

test("a task with no card is card_missing, a marker with a missing desk root is held, and a desk with no markers is not_bound", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, [["t", "kept"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/kept/work.md": "x\n", "t/gone/work.md": "x\n", "_friction/note.md": "not a task\n", "t/track.md": "x\n" })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(reasonsOf(result, "gone"), ["card_missing"])
  assert.deepEqual(reasonsOf(result, "kept"), ["not_bound"])
  assert.equal(mismatchOf(result, "kept")[0].detail, "no_consenting_store", "unbound work is named even where no store has opted in")
  assert.equal(result.counts.matched, 0, "and never counts as matched")
  await setConsent(env, { store: STORE, contribute: false })
  assert.equal(mismatchOf(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env }), "kept")[0].detail, "no_consenting_store", "a no is not a consenting store")
  assert.equal(result.tasks.length, 2, "only task folders are tasks")
  const root = await factoryStateRoot(env)
  await mkdir(path.join(root, "markers"), { recursive: true })
  await writeFile(path.join(root, "markers", `claude-code-${sessionId(1)}.json`), JSON.stringify({
    schema_version: 1, host: "claude-code", session_id: sessionId(1), log_path: path.join(desk, "x.jsonl"), cwd: desk, desk_root: null, end_reason: null,
    ended_at: "2026-09-25T09:30:00.000Z", plugins: [{ name: "desk", version: "1.0.0" }], updated_at: "2026-09-25T09:30:00.000Z",
  }))
  assert.equal(reasonsOf(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env }), "kept")[0], "not_bound", "a marker with no desk root is not this desk's")
}))

test("a crew desk reads desks/<alias> only", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await makeDesk(desk)
  repo.commit("2026-09-20T00:00:00Z", { "desks/ari/t/mine/task.md": cardText(), "desks/bo/t/theirs/task.md": cardText(), "t/root/task.md": cardText() }, "seed")
  repo.commit("2026-09-25T10:00:00Z", { "desks/ari/t/mine/work.md": "x\n", "desks/bo/t/theirs/work.md": "x\n", "t/root/work.md": "x\n" })
  const result = reconcile({ deskRoot: desk, personPrefix: "desks/ari", since: SINCE, until: UNTIL, env })
  assert.deepEqual(result.mismatches.map((item) => item.slug), ["mine"])
  assert.equal(result.desk.person, "ari")
  assert.equal(reconcile({ deskRoot: desk, personPrefix: "desks", since: SINCE, until: UNTIL, env }).ok, false)
}))

// A store checkout with the facts of the given local facts, published the way a flush publishes them.
function publishTo(storeDir, local, options) {
  const { published } = toPublished(local, { visibility: () => "public", storeVisibility: "public", ...options })
  mkdirSync(path.join(storeDir, "facts"), { recursive: true })
  writeFileSync(path.join(storeDir, "facts", publishedFileName(published)), serializePublished(published))
  return published
}

function localFor(n, job, { created = "2026-09-20T00:00:00.000Z" } = {}) {
  const facts = structuredClone(GOLDEN)
  facts.session.id = sessionId(n)
  facts.jobs = [{ job, basis: ["desk_tool"], task_created_at: created, transitions: [], observed: { status: "processing", at: null } }]
  return facts
}

test("a store job in the window with no desk activity is store_only; a private desk places it with the card's created plus the offset", () => scratch(async (context) => {
  const { desk, env, base } = context
  const remote = "https://github.com/acme/desk.git"
  const repo = await makeDesk(desk, { remote })
  repo.commit("2026-09-20T00:00:00Z", { "t/idle/task.md": cardText(), "t/early/task.md": cardText(), "t/busy/task.md": cardText(), "t/nocreated/task.md": cardText({ created: null }), "t/idle2/task.md": cardText() }, "seed")
  repo.commit("2026-09-25T10:00:00Z", { "t/busy/work.md": "x\n", "t/idle/task.md": cardText({ updated: "2026-09-25T10:00:00.000Z" }) })
  const root = await factoryStateRoot(env)
  await writeFile(path.join(root, "visibility.json"), JSON.stringify({ "acme/desk": { visibility: "private", checked_at: "2026-09-25T00:00:00.000Z" } }))
  const store = path.join(base, "store")
  const idle = jobOf(desk, "t", "idle", remote)
  const early = jobOf(desk, "t", "early", remote)
  const busy = jobOf(desk, "t", "busy", remote)
  publishTo(store, localFor(1, idle), { deskVisibility: "private" })
  publishTo(store, { ...localFor(2, early), session: { ...localFor(2, early).session, started_at: "2026-09-10T08:00:00.000Z", ended_at: "2026-09-10T09:30:00.000Z", derived_through: "2026-09-10T09:30:00.000Z" } }, { deskVisibility: "private" })
  publishTo(store, localFor(3, busy), { deskVisibility: "private" })
  publishTo(store, localFor(4, jobOf(desk, "t", "nocreated", remote), { created: null }), { deskVisibility: "private" })
  publishTo(store, localFor(5, busy), { deskVisibility: "private" })
  publishTo(store, localFor(6, jobOf(desk, "t", "idle2", remote)), { deskVisibility: "private" })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, undefined)
  assert.deepEqual(result.mismatches.filter((item) => item.reason === "store_only").map((item) => item.slug), ["idle", "idle2"], "a store session before the window, or with no card time to place it by, is not store_only")
  assert.deepEqual(result.tasks.find((task) => task.slug === "idle").store.sessions, got(1))
  assert.deepEqual(result.tasks.find((task) => task.slug === "busy").store.sessions, got(2))
  assert.deepEqual(reasonsOf(result, "idle"), ["store_only"], "a card-only edit is no real work, so the store's session is the only mismatch")
  assert.ok(!result.housekeeping_cards.some((card) => card.slug === "idle"), "a card listed in tasks is not listed as housekeeping")
  assert.equal(result.tasks.find((task) => task.slug === "idle2").activity.length, 0)
  assert.deepEqual(reasonsOf(result, "busy"), ["not_bound"])
  const bare = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(bare.mismatches.map((item) => item.reason), ["not_bound"], "without --store the store is not read")
  assert.deepEqual(bare.housekeeping_cards, [{ track: "t", slug: "idle" }], "the idle card is housekeeping when nothing places a store session")
  assert.deepEqual(bare.tasks[0].store, { checked: false })
}))

test("a store-only row for a known card with no activity carries store.sessions as a measure, like every other row", () => scratch(async (context) => {
  const { desk, env, base } = context
  const repo = await makeDesk(desk, { remote: REMOTE })
  repo.commit("2026-09-20T00:00:00Z", { "t/ghost/task.md": cardText() }, "seed")
  await setVisibility(env, "private")
  const store = path.join(base, "store")
  publishTo(store, localFor(1, jobOf(desk, "t", "ghost", REMOTE)), { deskVisibility: "private" })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
  assert.deepEqual(reasonsOf(result, "ghost"), ["store_only"])
  assert.deepEqual(result.tasks.find((task) => task.slug === "ghost").store, { checked: true, sessions: got(1) })
}))

test("with --store and a visibility answer that is expired or absent, the store is not compared: not_checked, a warning, and no store_only rows", () => scratch(async (context) => {
  const { desk, env, base } = context
  const repo = await makeDesk(desk, { remote: REMOTE })
  repo.commit("2026-09-20T00:00:00Z", { "t/ghost/task.md": cardText(), "t/busy/task.md": cardText() }, "seed")
  repo.commit("2026-09-25T10:00:00Z", { "t/busy/work.md": "x\n" })
  const store = path.join(base, "store")
  publishTo(store, localFor(1, jobOf(desk, "t", "ghost", REMOTE)), { deskVisibility: "private" })
  publishTo(store, localFor(2, jobOf(desk, "t", "busy", REMOTE)), { deskVisibility: "private" })
  const notChecked = { state: "not_checked", reason: "visibility_not_known" }
  const check = (label) => {
    const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
    assert.ok(result.warnings.includes("visibility_not_known"), label)
    assert.deepEqual(result.mismatches.filter((item) => item.reason === "store_only"), [], label)
    assert.deepEqual(result.counts.status_unobserved, notChecked, label)
    assert.ok(result.tasks.length > 0)
    for (const task of result.tasks) assert.deepEqual(task.store, { checked: false, sessions: notChecked }, label)
    assert.equal(result.warnings.includes("machine_secret_unavailable"), false, `${label}: the store was never searched`)
  }
  check("absent")
  await setVisibility(env, "private", "2026-09-17T00:00:00.000Z")
  check("expired")
}))

test("a session copied into two stores' outboxes tells its story once", () => scratch(async (context) => {
  const { desk, env } = context
  await standardDesk(desk, [["t", "w"]], { remote: REMOTE })
  await addSession(context, 1, "t", "w", { remote: REMOTE, boundBy: "focus" })
  await addSession(context, 1, "t", "w", { remote: REMOTE, boundBy: "focus", store: "example-org/other-store", marker: false, receipt: null })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.equal(result.tasks[0].story.length, 1)
}))

test("a store job the desk does not know is store_only with no track or slug, placed by this machine's local facts", () => scratch(async (context) => {
  const { desk, env, base } = context
  const remote = "https://github.com/acme/desk.git"
  const repo = await makeDesk(desk, { remote })
  repo.commit("2026-09-20T00:00:00Z", { "t/known/task.md": cardText() }, "seed")
  const root = await factoryStateRoot(env)
  await writeFile(path.join(root, "visibility.json"), JSON.stringify({ "ACME/Desk": { visibility: "internal", checked_at: "2026-09-25T00:00:00.000Z" } }))
  const stranger = "00000000000000000000000000000001"
  await setConsent(env, { store: STORE, contribute: true })
  const local = localFor(9, stranger)
  assert.equal((await writeLocalFacts(env, STORE, local)).written, true)
  const store = path.join(base, "store")
  publishTo(store, local, { deskVisibility: "private" })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
  assert.deepEqual(result.mismatches.map(({ track, slug, job, reason }) => ({ track, slug, job, reason })), [{ track: null, slug: null, job: stranger, reason: "store_only" }])
}))

test("a private desk prints the plain id of a store job it cannot map, which is public in the store", () => scratch(async (context) => {
  const { desk, env, base } = context
  const repo = await makeDesk(desk, { remote: "https://github.com/acme/desk.git" })
  repo.commit("2026-09-20T00:00:00Z", { "t/known/task.md": cardText() }, "seed")
  const root = await factoryStateRoot(env)
  await writeFile(path.join(root, "visibility.json"), JSON.stringify({ "acme/desk": { visibility: "private", checked_at: "2026-09-25T00:00:00.000Z" } }))
  await setConsent(env, { store: STORE, contribute: true })
  assert.equal((await writeLocalFacts(env, STORE, localFor(9, "00000000000000000000000000000001"))).written, true)
  const store = path.join(base, "store")
  const other = "00000000000000000000000000000002"
  publishTo(store, localFor(9, other), { deskVisibility: "private" })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
  assert.deepEqual(result.mismatches.map(({ track, slug, job, reason }) => ({ track, slug, job, reason })), [{ track: null, slug: null, job: other, reason: "store_only" }])
}))

test("a public desk's keyed store job matches its local job, and the secret never appears", () => scratch(async (context) => {
  const { desk, env, base } = context
  const remote = "https://github.com/acme/public-desk.git"
  const repo = await makeDesk(desk, { remote })
  repo.commit("2026-09-20T00:00:00Z", { "t/shared/task.md": cardText(), "t/quiet/task.md": cardText(), "t/tidy/task.md": cardText() }, "seed")
  repo.commit("2026-09-25T10:00:00Z", { "t/shared/work.md": "x\n", "t/tidy/task.md": cardText({ updated: "2026-09-25T10:00:00.000Z" }) })
  const root = await factoryStateRoot(env)
  const secret = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + 11) % 256))
  writeFileSync(path.join(root, "machine-secret"), secret)
  chmodSync(path.join(root, "machine-secret"), 0o600)
  await writeFile(path.join(root, "visibility.json"), JSON.stringify({ "acme/public-desk": { visibility: "public", checked_at: "2026-09-25T00:00:00.000Z" } }))
  await addSession(context, 1, "t", "shared", { remote })
  const plain = jobOf(desk, "t", "shared", remote)
  const quiet = jobOf(desk, "t", "quiet", remote)
  const store = path.join(base, "store")
  const published = publishTo(store, localFor(1, plain), { deskVisibility: "public", machineSecret: new Uint8Array(secret) })
  assert.equal(published.jobs[0].job, keyedJobId(plain, new Uint8Array(secret)))
  // Another machine's session of an idle task: keyed, with no timing, and nothing here to place it by.
  publishTo(store, localFor(2, quiet), { deskVisibility: "public", machineSecret: new Uint8Array(secret) })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
  assert.deepEqual(result.tasks.find((task) => task.slug === "shared").store.sessions, got(1))
  assert.deepEqual(reasonsOf(result, "shared"), [])
  assert.deepEqual(reasonsOf(result, "quiet"), [], "a keyed job with no timing and no local facts cannot be placed in the window")
  const text = JSON.stringify(result)
  assert.ok(!text.includes(secret.toString("hex")) && !text.includes(secret.toString("base64")) && !text.includes(keyedJobId(plain, new Uint8Array(secret))), "neither the secret nor a keyed ID is printed")
  // Without the secret, the keyed IDs cannot be compared, which is a warning and not a failure.
  writeFileSync(path.join(root, "machine-secret"), Buffer.alloc(3))
  const blind = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
  assert.deepEqual(blind.warnings, ["machine_secret_unavailable"])
  assert.deepEqual(blind.tasks.find((task) => task.slug === "shared").store, { checked: true, sessions: NOT_RECORDED })
}))

test("a store checkout that is missing or holds a bad file warns and still reports", () => scratch(async (context) => {
  const { desk, env, base } = context
  const repo = await makeDesk(desk, { remote: "https://github.com/acme/desk.git" })
  repo.commit("2026-09-20T00:00:00Z", { "t/a/task.md": cardText() }, "seed")
  const root = await factoryStateRoot(env)
  await writeFile(path.join(root, "visibility.json"), JSON.stringify({ "acme/desk": { visibility: "private", checked_at: "2026-09-25T00:00:00.000Z" } }))
  const missing = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: path.join(base, "nostore"), env })
  assert.deepEqual(missing.warnings, ["store_facts_missing"])
  mkdirSync(path.join(base, "store", "facts"), { recursive: true })
  writeFileSync(path.join(base, "store", "facts", "claude-code-bad.json"), "{ not json")
  const bad = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: path.join(base, "store"), env })
  assert.deepEqual(bad.warnings, ["store_file_unreadable"])
  rmSync(path.join(base, "store", "facts", "claude-code-bad.json"))
  mkdirSync(path.join(base, "store", "facts", "claude-code-folder.json"))
  assert.deepEqual(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: path.join(base, "store"), env }).warnings, ["store_file_unreadable"], "a folder named like a facts file is unreadable too")
}))

test("bad arguments are usage errors, and a desk that cannot be read exits 1", async () => {
  const good = { desk: "/tmp/desk", since: SINCE, until: UNTIL }
  for (const flags of [
    { ...good, desk: "relative/desk" },
    { ...good, since: "yesterday" },
    { ...good, since: "2026-09-25" },
    { ...good, since: UNTIL, until: SINCE },
    { ...good, until: SINCE },
    { ...good, store: "" },
  ]) {
    await assert.rejects(runReconcileCommand(flags, { env: {} }), (error) => error.exit === 2, JSON.stringify(flags))
  }
  const errors = []
  const code = await main({ argv: ["reconcile", "--desk", "relative", "--since", SINCE, "--until", UNTIL], env: {}, write: () => assert.fail("a usage error prints nothing"), logError: (text) => errors.push(text) })
  assert.equal(code, 2)
  assert.match(errors.join(""), /^factory: reconcile: --desk is not an absolute path\. Fix: /u)
  assert.equal((await runReconcileCommand({ desk: "/nonexistent-desk-folder", since: SINCE, until: UNTIL }, { env: {} })).ok, false)
})

test("the command runs end to end, accepts offset times and prints one JSON value with exit 0 even when mismatches exist", () => scratch(async (context) => {
  const { desk, env, base } = context
  const repo = await standardDesk(desk, [["t", "lonely"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/lonely/work.md": "x\n" })
  const written = []
  const code = await main({ argv: ["reconcile", "--desk", desk, "--since", "2026-09-25T02:00:00+02:00", "--until", UNTIL, "--store", path.join(base, "store")], env, write: (text) => written.push(text), logError: () => {} })
  assert.equal(code, 0)
  const output = JSON.parse(written.join(""))
  assert.equal(output.ok, true)
  assert.equal(output.window.since, SINCE)
  assert.deepEqual(output.mismatches.map((item) => item.reason), ["not_bound"])
  assert.deepEqual(output.warnings, ["machine_secret_unavailable", "store_facts_missing"], "a desk with no known-private remote needs the secret to compare keyed IDs")
}))

test("Git missing or failing is a warning, never a throw; so is a desk that is not a repository", () => scratch(async (context) => {
  const { desk, env, base } = context
  const repo = await standardDesk(desk, [["t", "a"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/a/work.md": "x\n" })
  const missing = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env, git: path.join(base, "no-such-git") })
  assert.equal(missing.ok, true)
  assert.ok(missing.warnings.includes("git_log_failed"))
  assert.deepEqual(missing.mismatches, [])
  const failing = path.join(base, "failing-git")
  writeFileSync(failing, "#!/bin/sh\nexit 3\n")
  chmodSync(failing, 0o755)
  assert.ok(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env, git: failing }).warnings.includes("git_log_failed"))
  const plain = path.join(base, "plain")
  mkdirSync(plain)
  const notRepo = reconcile({ deskRoot: plain, since: SINCE, until: UNTIL, env })
  assert.equal(notRepo.ok, true)
  assert.ok(notRepo.warnings.includes("git_log_failed"))
}))

test("a git that dies partway, or prints nonsense, gives what parsed and no throw", { skip: NO_SHEBANG_SCRIPTS }, () => scratch(async (context) => {
  const { desk, env, base } = context
  await standardDesk(desk, [["t", "a"]])
  const odd = path.join(base, "odd-git")
  writeFileSync(odd, "#!/bin/sh\nprintf 'garbage'\nprintf '\\036nothex\\0037\\0'\nprintf '\\036%s\\0372026-09-25T10:00:00Z\\0\\nM\\0t/a/work.md\\0' 0123456789abcdef0123456789abcdef01234567\n")
  chmodSync(odd, 0o755)
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env, git: odd })
  assert.equal(result.ok, true)
  assert.deepEqual(result.mismatches.map((item) => item.reason), ["not_bound"])
}))

test("bad local state files are warnings, not failures", () => scratch(async (context) => {
  const { desk, env, base } = context
  const repo = await standardDesk(desk, [["t", "a"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/a/work.md": "x\n" })
  const root = await factoryStateRoot(env)
  const junk = "{ not json"
  await writeFile(path.join(root, "consent.json"), junk)
  await writeFile(path.join(root, "status.json"), junk)
  await writeFile(path.join(root, "visibility.json"), junk)
  await mkdir(path.join(root, "delivered"), { recursive: true })
  await writeFile(path.join(root, "delivered", "ourostack__factory.json"), junk)
  await mkdir(path.join(root, "outbox", "ourostack__factory"), { recursive: true })
  await writeFile(path.join(root, "outbox", "ourostack__factory", `claude-code-${sessionId(1)}.json`), junk)
  // The same file kept in retracted-copies is one file, read once.
  await mkdir(path.join(root, "retracted-copies", "ourostack__factory"), { recursive: true })
  await writeFile(path.join(root, "retracted-copies", "ourostack__factory", `claude-code-${sessionId(1)}.json`), junk)
  await mkdir(path.join(root, "markers"), { recursive: true })
  await writeFile(path.join(root, "markers", `claude-code-${sessionId(2)}.json`), junk)
  await writeFile(path.join(root, "markers", "notes.txt"), "ignored")
  const store = path.join(base, "store")
  mkdirSync(path.join(store, "facts"), { recursive: true })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
  assert.equal(result.ok, true)
  assert.deepEqual(result.mismatches.map(({ reason, detail }) => [reason, detail]), [["not_bound", "unbound_markers_0"]], "an unreadable consent file never reads as nobody opted in")
  assert.deepEqual([...result.warnings].sort(), ["consent_unreadable", "machine_secret_unavailable", "marker_unreadable", "outbox_file_unreadable", "status_unreadable", "visibility_unreadable"])
  // A delivery record that cannot be read warns the moment a session needs it.
  const now = await addBoundSession(context)
  assert.ok(now.warnings.includes("delivered_unreadable"))
}))

async function addBoundSession(context) {
  const { desk, env } = context
  const root = await factoryStateRoot(env)
  await writeFile(path.join(root, "consent.json"), JSON.stringify({ schema_version: 1, stores: { [STORE]: { contribute: true, account: "a", intake_id: "0123456789abcdef" } } }))
  await writeFile(path.join(root, "status.json"), JSON.stringify({ last_flush: {}, derivations: { [`claude-code-${sessionId(3)}.json`]: { binding_version: BINDING_VERSION, store: STORE, checked_route: STORE } } }))
  const facts = structuredClone(GOLDEN)
  facts.session.id = sessionId(3)
  facts.jobs = [{ job: jobOf(desk, "t", "a"), basis: ["desk_tool"], task_created_at: null, transitions: [], observed: null }]
  await writeFile(path.join(root, "outbox", "ourostack__factory", `claude-code-${sessionId(3)}.json`), JSON.stringify(facts))
  return reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
}

test("no prompt text, log content or secret appears in the output", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, [["t", "a"], ["t", "b"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/a/work.md": `${SENTINEL}\n`, "t/b/work.md": "x\n" }, SENTINEL)
  await addSession(context, 1, "t", "a")
  const root = await factoryStateRoot(env)
  writeFileSync(path.join(root, "machine-secret"), Buffer.from(SENTINEL.padEnd(32, "!")))
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  const text = JSON.stringify(result)
  assert.ok(text.length > 100)
  assert.ok(!text.includes("PRIVATE") && !text.includes("SENTINEL") && !text.includes("must never persist"))
  assert.ok(!text.includes("machine-secret"))
  assert.deepEqual(Object.keys(result).sort(), ["counts", "desk", "housekeeping_cards", "mismatches", "ok", "sessions", "tasks", "unbound_markers", "window"])
  assert.deepEqual(Object.keys(result.desk), ["person"], "the desk is named by its person alias, never by its path")
}))

test("a task with no bound session is always not_bound; the desk's unbound markers are listed with their own reasons, inside the window only", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, [["t", "orphan"], ["t", "fine"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/orphan/work.md": "x\n", "t/fine/work.md": "x\n" })
  await addSession(context, 1, "t", "fine", { store: OTHER, markerStore: OTHER })
  await setConsent(env, { store: STORE, contribute: true })
  const root = await factoryStateRoot(env)
  const logPath = path.join(desk, "..", "orphan.jsonl")
  await writeFile(logPath, SENTINEL)
  const marker = (n, store, log = logPath, extra = {}) => writeMarker(root, { name: `claude-code-${sessionId(n)}.json`, host: "claude-code", id: sessionId(n), desk, logPath: log, store, ...extra })
  await marker(2, STORE, path.join(desk, "..", "missing.jsonl"))
  await marker(3, "acme/unconsented")
  await marker(4, STORE, path.join(desk, "..", "also-missing.jsonl"))
  // An open session is placed in the window by its last update.
  await writeMarker(root, { name: `claude-code-${sessionId(5)}.json`, host: "claude-code", id: sessionId(5), desk, logPath: path.join(desk, "..", "open.jsonl"), store: STORE, endedAt: null, updatedAt: "2026-09-25T09:30:00.000Z" })
  // A marker's file name must be its own session's.
  await writeFile(path.join(root, "markers", `claude-code-${sessionId(6)}.json`), readFileSync(path.join(root, "markers", `claude-code-${sessionId(4)}.json`)))
  // Markers outside the window do not count: one from after the window, one from before it, and one exactly at its end.
  await marker(7, "acme/unconsented", logPath, { endedAt: "2026-09-27T00:00:00.000Z" })
  await marker(8, "acme/unconsented", logPath, { endedAt: "2026-09-01T00:00:00.000Z" })
  await marker(9, STORE, logPath, { endedAt: UNTIL })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(mismatchOf(result, "orphan").map(({ reason, detail }) => ({ reason, detail })), [{ reason: "not_bound", detail: "unbound_markers_5" }])
  assert.deepEqual(reasonsOf(result, "fine"), [])
  assert.deepEqual(result.unbound_markers, [
    { session: `claude-code-${sessionId(2)}`, reason: "log_missing", detail: "log_absent" },
    { session: `claude-code-${sessionId(3)}`, reason: "not_opted_in", detail: "store_without_consent" },
    { session: `claude-code-${sessionId(4)}`, reason: "log_missing", detail: "log_absent" },
    { session: `claude-code-${sessionId(5)}`, reason: "log_missing", detail: "log_absent" },
    { session: `claude-code-${sessionId(9)}`, reason: null, detail: "marker_not_bound" },
  ])
  assert.equal(result.counts.by_reason.not_bound, 1, "counts stay task-based")
}))

test("planted sentinels in state files, store files, quarantine records and markers never reach the output", () => scratch(async (context) => {
  const { desk, env, base } = context
  const repo = await standardDesk(desk, [["t", "a"], ["t", "q"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/a/work.md": "x\n", "t/q/work.md": "x\n" })
  const quarantined = await addSession(context, 1, "t", "q", { held: "invalid" })
  const root = await factoryStateRoot(env)
  const planted = `${SENTINEL} ${"private_prompt_must_never_persist"}`
  const forms = [SENTINEL, "PRIVATE", "must never persist", "must_never_persist"]
  const clean = (result, label) => {
    const text = JSON.stringify(result)
    for (const form of forms) assert.ok(!text.includes(form), `${label}: ${form}`)
    return result
  }
  // A quarantine record whose reason is the sentinel, and a marker file that carries it.
  await writeFile(path.join(root, "quarantine", quarantined.slug, quarantined.name), JSON.stringify({ reason: planted, at: planted }))
  await writeFile(path.join(root, "markers", `claude-code-${sessionId(2)}.json`), `{ ${planted}`)
  await writeMarker(root, { name: `claude-code-${sessionId(3)}.json`, host: "claude-code", id: sessionId(3), desk, logPath: path.join(base, `${planted}.jsonl`), store: STORE })
  const store = path.join(base, "store")
  mkdirSync(path.join(store, "facts"), { recursive: true })
  writeFileSync(path.join(store, "facts", "claude-code-bad.json"), `{ ${planted}`)
  writeFileSync(path.join(root, "machine-secret"), Buffer.from(planted.padEnd(32, "!")))
  const first = clean(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env }), "quarantine")
  assert.equal(mismatchOf(first, "q")[0].detail, "refused_other")
  assert.ok(first.warnings.includes("store_file_unreadable") && first.warnings.includes("marker_unreadable"))
  assert.ok(first.unbound_markers.length > 0)
  // Corrupt state files, each holding the sentinel.
  for (const file of ["status.json", "consent.json", "visibility.json"]) await writeFile(path.join(root, file), `{ ${planted}`)
  await writeFile(path.join(root, "delivered", `${quarantined.slug}.json`), `{ ${planted}`)
  const second = clean(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env }), "state")
  for (const code of ["consent_unreadable", "status_unreadable", "visibility_unreadable"]) assert.ok(second.warnings.includes(code), code)
}))

test("a store_only row for a keyed job this desk cannot map prints job null, never the keyed id", () => scratch(async (context) => {
  const { desk, env, base } = context
  const remote = "https://github.com/acme/public-desk.git"
  const repo = await makeDesk(desk, { remote })
  repo.commit("2026-09-20T00:00:00Z", { "t/known/task.md": cardText() }, "seed")
  const root = await factoryStateRoot(env)
  const secret = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 5 + 3) % 256))
  writeFileSync(path.join(root, "machine-secret"), secret)
  chmodSync(path.join(root, "machine-secret"), 0o600)
  await writeFile(path.join(root, "visibility.json"), JSON.stringify({ "acme/public-desk": { visibility: "public", checked_at: "2026-09-25T00:00:00.000Z" } }))
  await setConsent(env, { store: STORE, contribute: true })
  // This machine has facts for session 9 (placing it in the window) under one job; the store holds the session under another, keyed.
  assert.equal((await writeLocalFacts(env, STORE, localFor(9, "00000000000000000000000000000001"))).written, true)
  const store = path.join(base, "store")
  const stranger = "00000000000000000000000000000002"
  const published = publishTo(store, localFor(9, stranger), { deskVisibility: "public", machineSecret: new Uint8Array(secret) })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
  assert.deepEqual(result.mismatches.map(({ track, slug, job, reason }) => ({ track, slug, job, reason })), [{ track: null, slug: null, job: null, reason: "store_only" }])
  assert.ok(!JSON.stringify(result).includes(published.jobs[0].job))
}))

test("an unexpected failure is a result, not a throw", () => scratch(async ({ desk }) => {
  const repo = await standardDesk(desk, [["t", "a"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/a/work.md": "x\n" })
  assert.deepEqual(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env: null }), { ok: false, code: "reconcile_failed_unexpectedly", error: "reconcile: Run it again: it failed unexpectedly" })
}))

test("the commit rule is the binder's: housekeeping drops, a sweep binds nothing, and the verdict says which", () => {
  const rule = taskCommitRule({ alias: null, isCardHousekeeping: (sha, file) => file === "t/tidy/task.md" })
  assert.deepEqual(rule("s", ["t/a/task.md", "t/tidy/task.md", "_meta/x.md", 7, "t/a/doc.md"]), {
    tasks: [{ track: "t", slug: "a", bare: false }], real: [{ track: "t", slug: "a", bare: false }],
    touched: [{ track: "t", slug: "a", bare: false }, { track: "t", slug: "tidy", bare: true }], mass: false,
  })
  const sweep = rule("s", ["t/a/x.md", "t/b/x.md", "t/c/x.md", "t/d/x.md"])
  assert.deepEqual(sweep.tasks, [])
  assert.equal(sweep.real.length, 4)
  assert.equal(sweep.mass, true)
  assert.equal(rule("s", ["t/a/x.md", "t/b/x.md", "t/c/x.md", "t/tidy/task.md"]).mass, false, "a housekeeping card does not count toward a sweep")
  assert.ok(normalizeRemote("https://github.com/acme/desk.git"))
})

test("a session whose marker now routes to another store is route_changed, never not_delivered or delivered, read as the flush reads routes", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, [["t", "moved"], ["t", "movedsent"], ["t", "stays"], ["t", "pruned"]])
  for (const slug of ["moved", "movedsent", "stays", "pruned"]) repo.commit("2026-09-25T15:00:00Z", { [`t/${slug}/work.md`]: "real\n" })
  // The markers were written now, as a hook writes them, so they say where each session routes today.
  await addSession(context, 30, "t", "moved", { delivered: false, markerStore: OTHER })
  await addSession(context, 31, "t", "movedsent", { markerStore: OTHER })
  await addSession(context, 32, "t", "stays")
  // Delivered to OTHER under a marker past the 30 days that names STORE: the marker says nothing new, so the session stays in OTHER's
  // outbox and the older pipeline check names the store it was delivered to.
  await addSession(context, 33, "t", "pruned", { store: OTHER })
  const root = await factoryStateRoot(env)
  for (const [n, at] of [[30, Date.now()], [31, Date.now()], [32, Date.now()], [33, Date.now() - 40 * 24 * 60 * 60 * 1000]]) {
    const file = path.join(root, "markers", `claude-code-${sessionId(n)}.json`)
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), updated_at: new Date(at).toISOString() }))
  }
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(reasonsOf(result, "moved"), ["route_changed"])
  assert.equal(mismatchOf(result, "moved")[0].detail, "routes_elsewhere")
  assert.deepEqual(reasonsOf(result, "movedsent"), ["route_changed"])
  assert.deepEqual(reasonsOf(result, "stays"), [])
  assert.deepEqual(reasonsOf(result, "pruned"), ["route_changed"])
  assert.equal(mismatchOf(result, "pruned")[0].detail, "delivered_to_other_store")
}))

test("a tombstoned session routes elsewhere, a stale copy and a stalled retraction are route_changed too, and an unreadable retracting file reads as none", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, [["t", "tomb"], ["t", "stalecopy"], ["t", "stall"], ["t", "elsewhere"]])
  for (const slug of ["tomb", "stalecopy", "stall", "elsewhere"]) repo.commit("2026-09-25T15:00:00Z", { [`t/${slug}/work.md`]: "real\n" })
  const tomb = await addSession(context, 40, "t", "tomb", { delivered: false })
  const stale = await addSession(context, 41, "t", "stalecopy", { delivered: false })
  const stall = await addSession(context, 42, "t", "stall", { delivered: false })
  await addSession(context, 43, "t", "elsewhere", { store: OTHER, markerStore: OTHER })
  const root = await factoryStateRoot(env)
  // Every marker is past the 30 days, so it says nothing new.
  for (const n of [40, 41, 42, 43]) {
    const file = path.join(root, "markers", `claude-code-${sessionId(n)}.json`)
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), updated_at: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString() }))
  }
  await writeStatus(env, { derivations: { [stale.name]: { store: STORE, route: OTHER, binding_version: BINDING_VERSION } } })
  mkdirSync(path.join(root, "retracting"), { recursive: true })
  writeFileSync(path.join(root, "retracting", `${tomb.slug}.json`), JSON.stringify({ [tomb.name]: { path: `facts/${tomb.name}`, blob: blob(40), done: true }, [stall.name]: { path: `facts/${stall.name}`, blob: blob(42) } }))
  writeFileSync(path.join(root, "retracting", `${OTHER.replace("/", "__")}.json`), "{ not json")
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(mismatchOf(result, "tomb").map(({ reason, detail }) => [reason, detail]), [["route_changed", "routes_elsewhere"]])
  assert.deepEqual(mismatchOf(result, "stalecopy").map(({ reason, detail }) => [reason, detail]), [["route_changed", "stale_copy"]])
  assert.deepEqual(mismatchOf(result, "stall").map(({ reason, detail }) => [reason, detail]), [["route_changed", "retraction_stalled"]])
  assert.deepEqual(reasonsOf(result, "elsewhere"), [])
}))

test("a session whose desk declaration is invalid is frozen: held as store_unresolved, never a stale copy", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, [["t", "broken"]])
  repo.commit("2026-09-25T15:00:00Z", { "t/broken/work.md": "real\n" })
  const session = await addSession(context, 50, "t", "broken", { delivered: false })
  // Its last known route is the other store, so a readable route would make it stale here; the desk's declaration is unreadable.
  await writeStatus(env, { derivations: { [session.name]: { store: STORE, route: OTHER, binding_version: BINDING_VERSION } } })
  mkdirSync(path.join(desk, "_meta"), { recursive: true })
  writeFileSync(path.join(desk, "_meta", "factory.json"), "{ not json")
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(mismatchOf(result, "broken").map(({ reason, detail }) => [reason, detail]), [["held", "store_unresolved"]])
}))

// ---- declared focus: real work, tidy housekeeping, story ----

const HOUR = 3600000
const DAY = 24 * HOUR
const FIVE_DAYS = { started_at: "2026-09-23T08:00:00.000Z", ended_at: "2026-09-28T08:00:00.000Z", derived_through: "2026-09-28T08:00:00.000Z" }
const sessionName = (n) => `claude-code-${sessionId(n)}`

test("tidy commits are housekeeping by trailer or subject; the subject is matched and never printed", () => scratch(async ({ desk, env }) => {
  const repo = await standardDesk(desk, ["tidy", "rv1", "rv2", "trailer", "real", "lookalike", "falsy", "both"].map((slug) => ["t", slug]))
  const day = (hour) => `2026-09-25T${hour}:00:00Z`
  repo.commit(day("10"), { "t/tidy/doc.md": "x\n" }, `Tidy desk ${SENTINEL}`)
  repo.commit(day("11"), { "t/rv1/doc.md": "x\n" }, "Revert the desk tidy")
  repo.commit(day("12"), { "t/rv2/doc.md": "x\n" }, 'Revert "Tidy desk cards"')
  repo.commit(day("13"), { "t/trailer/doc.md": "x\n" }, "cleanup\n\nDesk-Tidy: true")
  repo.commit(day("14"), { "t/real/doc.md": "x\n" }, "Add the doc")
  repo.commit(day("15"), { "t/lookalike/doc.md": "x\n" }, "Tidying the doc")
  repo.commit(day("16"), { "t/falsy/doc.md": "x\n" }, "edit\n\nDesk-Tidy: false")
  repo.commit(day("17"), { "t/both/doc.md": "x\n" }, "Tidy desk again")
  repo.commit(day("18"), { "t/both/more.md": "y\n" }, "Write more")
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(result.housekeeping_cards.map((card) => card.slug), ["rv1", "rv2", "tidy", "trailer"])
  assert.deepEqual(result.tasks.map((task) => task.slug), ["both", "falsy", "lookalike", "real"], "a card with one real commit among tidy ones is real work")
  assert.ok(!JSON.stringify(result).includes("SENTINEL") && !JSON.stringify(result).includes("PRIVATE"))
}))

test("a real commit made inside another task's session own_activity is mentioned, not a mismatch; one nobody's own_activity covers is not_bound", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, ["main", "other", "partial", "orphan", "ghost", "late", "abroad", "junk", "foreign", "foreign2", "foreign3", "junkowner", "edge", "edge0", "dup"].map((slug) => ["t", slug]))
  repo.commit("2026-09-25T08:30:00Z", { "t/other/work.md": "x\n", "t/partial/work.md": "x\n" })
  repo.commit("2026-09-25T12:00:00Z", { "t/partial/more.md": "x\n", "t/orphan/work.md": "x\n" })
  repo.commit("2026-09-25T08:40:00Z", { "t/main/work.md": "x\n" })
  repo.commit("2026-09-25T09:10:00Z", { "t/ghost/work.md": "x\n" })
  repo.commit("2026-09-25T09:20:00Z", { "t/late/work.md": "x\n" })
  // A commit exactly at the end and at the start of another task's own activity is inside it; one inside two owners belongs to the one bound to its task.
  repo.commit("2026-09-25T08:50:00Z", { "t/edge/work.md": "x\n" })
  repo.commit("2026-09-25T08:00:00Z", { "t/edge0/work.md": "x\n" })
  repo.commit("2026-09-25T08:40:00Z", { "t/dup/work.md": "x\n" })
  await addSession(context, 1, "t", "main", { boundBy: "focus", ownActivity: [[0, 3000000]] })
  // A session that bound no task owns the time of ghost's commit: it is not "another task's" session.
  await addSession(context, 2, "t", "ghost", { noJobs: true, ownActivity: [[3300000, 5400000]] })
  // A session that recorded no own activity at all claims no commit.
  await addSession(context, 3, "t", "late", { boundBy: "focus", ownActivity: [] })
  await addSession(context, 8, "t", "dup", { boundBy: "focus", ownActivity: [[2300000, 2500000]] })
  // Another desk's session, and a session whose own_activity is not a list of spans, own nothing here.
  repo.commit("2026-09-25T08:52:00Z", { "t/abroad/work.md": "x\n", "t/junk/work.md": "x\n" })
  await addSession(context, 4, "t", "foreign", { boundBy: "focus", ownActivity: [[0, 5400000]], receiptFields: { desk_root: "/nonexistent/other/desk" } })
  await addSession(context, 5, "t", "foreign2", { boundBy: "focus", ownActivity: [[0, 5400000]], receiptFields: { desk_root: 7 } })
  await addSession(context, 6, "t", "foreign3", { boundBy: "focus", receiptFields: { own_activity: [[0, 5400000]] } })
  await addSession(context, 7, "t", "junkowner", { boundBy: "focus", ownActivity: ["x", [0], [null, 5], [0, "y"]] })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(reasonsOf(result, "abroad"), ["not_bound"], "another desk's sessions, and a receipt with no desk, own nothing")
  assert.deepEqual(reasonsOf(result, "junk"), ["not_bound"], "malformed spans own nothing")
  assert.deepEqual(reasonsOf(result, "other"), [], "mentioned is a count, not a mismatch")
  assert.deepEqual(reasonsOf(result, "main"), [])
  assert.deepEqual(reasonsOf(result, "late"), [])
  assert.deepEqual(reasonsOf(result, "partial"), ["not_bound"], "one commit nobody owns is enough")
  assert.deepEqual(reasonsOf(result, "orphan"), ["not_bound"])
  assert.deepEqual(reasonsOf(result, "ghost"), ["not_bound"], "a session bound to nothing mentions nothing")
  assert.deepEqual(reasonsOf(result, "edge"), [])
  assert.deepEqual(reasonsOf(result, "edge0"), [])
  assert.deepEqual(reasonsOf(result, "dup"), [])
  assert.deepEqual(result.counts.mentioned, got(3, { sessions: 5, sessions_not_recorded: 0 }), "three commits (the 08:30 one touches two tasks and counts once), from five sessions that recorded their own activity")
  assert.ok(result.tasks.some((task) => task.slug === "other"), "a task with only mentioned commits is still real work")
}))

test("placement uses a job's segments: a five-day session places the task on the day its segments cover", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, ["day1", "day2", "whole"].map((slug) => ["t", slug]))
  void repo
  // The session runs 09-23 08:00 to 09-28 08:00. day1 is held 09-24 08:00-09:00, day2 on 09-25 08:00-09:00, and a subagent-only job has no segments.
  await addSession(context, 1, "t", "day1", { span: FIVE_DAYS, agents: [0], segments: [{ start_ms: DAY, end_ms: DAY + HOUR }], boundBy: "focus" })
  await addSession(context, 2, "t", "day2", { span: FIVE_DAYS, agents: [0], segments: [{ start_ms: 2 * DAY, end_ms: 2 * DAY + HOUR }], boundBy: "focus" })
  await addSession(context, 3, "t", "whole", { span: FIVE_DAYS, agents: [1], boundBy: "none" })
  const slugs = (since, until) => reconcile({ deskRoot: desk, since, until, env }).tasks.map((task) => task.slug)
  assert.deepEqual(slugs("2026-09-25T00:00:00.000Z", "2026-09-26T00:00:00.000Z"), ["day2", "whole"])
  assert.deepEqual(slugs("2026-09-24T00:00:00.000Z", "2026-09-25T00:00:00.000Z"), ["day1", "whole"])
  assert.deepEqual(slugs("2026-09-27T00:00:00.000Z", "2026-09-27T12:00:00.000Z"), ["whole"], "with no segments the whole span places the job")
}))

test("each task's story lists its sessions by start with active time clipped to the job's segments, and how each was bound", () => scratch(async (context) => {
  const { desk, env } = context
  await standardDesk(desk, [["t", "tale"]], { remote: REMOTE })
  await setVisibility(env, "private")
  // Session 2 starts at 07:00 and holds every interval; session 1 starts at 08:00 and holds only its first five minutes of worker 0.
  await addSession(context, 1, "t", "tale", { remote: REMOTE, agents: [0], segments: [{ start_ms: 0, end_ms: 300000 }], boundBy: "focus" })
  await addSession(context, 2, "t", "tale", { remote: REMOTE, span: { started_at: "2026-09-25T07:00:00.000Z" }, boundBy: "inferred" })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  const task = result.tasks.find((item) => item.slug === "tale")
  assert.deepEqual(task.story, [
    { session: sessionName(2), start: "2026-09-25T07:00:00.000Z", active_ms: got(844000), bound_by: "inferred" },
    { session: sessionName(1), start: "2026-09-25T08:00:00.000Z", active_ms: got(249000), bound_by: "focus" },
  ])
  assert.deepEqual(reasonsOf(result, "tale"), [])
  // Facts a file can no longer be read as intervals and segments give no active time, which is not zero.
  const root = await factoryStateRoot(env)
  const file = path.join(root, "outbox", "ourostack__factory", `${sessionName(1)}.json`)
  const facts = JSON.parse(readFileSync(file, "utf8"))
  facts.jobs[0].segments = "garbled"
  writeFileSync(file, JSON.stringify(facts))
  const garbled = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(garbled.tasks.find((item) => item.slug === "tale").story.find((entry) => entry.session === sessionName(1)).active_ms, NOT_RECORDED)
}))

test("bound_by is reported per story entry: focus, inferred, subagent only, and not recorded where the receipt cannot say", () => scratch(async (context) => {
  const { desk, env } = context
  await standardDesk(desk, ["f", "i", "s", "old", "bare", "odd"].map((slug) => ["t", slug]))
  await addSession(context, 1, "t", "f", { boundBy: "focus" })
  await addSession(context, 2, "t", "i", { boundBy: "inferred" })
  await addSession(context, 3, "t", "s", { boundBy: "none" })
  await addSession(context, 4, "t", "old", { receipt: 4 })
  await addSession(context, 5, "t", "bare", {})
  await addSession(context, 6, "t", "odd", { boundBy: "bogus" })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  const by = (slug) => result.tasks.find((task) => task.slug === slug).story.map((entry) => entry.bound_by)
  assert.deepEqual(["f", "i", "s", "old", "bare", "odd"].map(by), [["focus"], ["inferred"], ["subagent_only"], ["not_recorded"], ["not_recorded"], ["not_recorded"]])
  assert.deepEqual(result.counts.bound_by, { focus: 1, inferred: 1, subagent_only: 1, not_recorded: 3 })
  assert.equal(Object.values(result.counts.bound_by).reduce((a, b) => a + b, 0), result.tasks.flatMap((task) => task.story).length, "the counts sum to the story entries")
}))

test("the receipt's two measures are reported per session and as totals; a receipt without them says not recorded, never zero", () => scratch(async (context) => {
  const { desk, env } = context
  await standardDesk(desk, ["a", "b", "c", "d", "e"].map((slug) => ["t", slug]))
  await addSession(context, 1, "t", "a", { boundBy: "focus", receiptFields: { segments_capped_ms: 5000, repo_unresolved: 2 } })
  await addSession(context, 2, "t", "b", { boundBy: "focus", receiptFields: { segments_capped_ms: 0, repo_unresolved: 0 } })
  await addSession(context, 3, "t", "c", { boundBy: "focus" })
  await addSession(context, 4, "t", "d", { boundBy: "focus", receiptFields: { segments_capped_ms: -1, repo_unresolved: "3" } })
  await addSession(context, 5, "t", "e", { boundBy: "focus", receiptFields: { segments_capped_ms: 7, repo_unresolved: 1.5 } })
  await addSession(context, 6, "t", "e", { receipt: null })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  const pick = ({ session, segments_capped_ms, repository_evidence_unavailable }) => [session, segments_capped_ms, repository_evidence_unavailable]
  const [g, nr] = [got, NOT_RECORDED]
  assert.deepEqual(result.sessions.map(pick), [
    [sessionName(1), g(5000), g(2)], [sessionName(2), g(0), g(0)], [sessionName(3), nr, nr],
    [sessionName(4), nr, nr], [sessionName(5), g(7), nr], [sessionName(6), nr, nr],
  ])
  assert.equal(result.sessions[0].start, "2026-09-25T08:00:00.000Z")
  assert.deepEqual(result.counts.segments_capped_ms, got(5007, { sessions: 3, sessions_not_recorded: 3 }), "a floor while some sessions are not recorded")
  assert.deepEqual(result.counts.repository_evidence_unavailable, got(2, { sessions: 2, sessions_not_recorded: 4 }))
  const none = reconcile({ deskRoot: desk, since: "2026-09-01T00:00:00.000Z", until: "2026-09-02T00:00:00.000Z", env })
  assert.deepEqual(none.counts.segments_capped_ms, NOT_RECORDED_OF(0), "no sessions means no measurement, not zero")
}))

test("an older binder's receipt measures nothing for this binder: its segments_capped_ms: 0 reads not recorded, never a measured zero", () => scratch(async (context) => {
  const { desk, env } = context
  await standardDesk(desk, [["t", "old"], ["t", "new"]])
  await addSession(context, 1, "t", "old", { boundBy: "focus", receipt: BINDING_RULES_VERSION - 1, receiptFields: { segments_capped_ms: 0, repo_unresolved: 0 } })
  await addSession(context, 2, "t", "new", { boundBy: "focus", receiptFields: { segments_capped_ms: 0, repo_unresolved: 0 } })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  const pick = ({ session, segments_capped_ms, repository_evidence_unavailable }) => [session, segments_capped_ms, repository_evidence_unavailable]
  assert.deepEqual(result.sessions.map(pick), [[sessionName(1), NOT_RECORDED, NOT_RECORDED], [sessionName(2), got(0), got(0)]])
  assert.deepEqual(result.counts.segments_capped_ms, got(0, { sessions: 1, sessions_not_recorded: 1 }))
  assert.ok(result.mismatches.some((item) => item.reason === "stale_binding"), "the old receipt is still reported as stale")
}))

test("cards that record why they have no report link are counted desk-wide, live and archived, by reason code, never echoing other text", () => scratch(async (context) => {
  const { desk, env } = context
  await standardDesk(desk, [["t", "a"]])
  const write = async (relative, reason) => {
    await mkdir(path.join(desk, path.dirname(relative)), { recursive: true })
    await writeFile(path.join(desk, relative), `---\nstatus: done\ncreated: 2026-09-20T00:00:00.000Z\nupdated: 2026-09-21T00:00:00.000Z\n${reason === null ? "" : `factory_report_unavailable: ${reason}\n`}---\n\n# Card\n`)
  }
  const before = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(before.counts.report_link_unavailable, { cards: 0, archived: 0, by_reason: {}, jobs_missing: { cards: 0, archived: 0, by_reason: {}, named: [] }, not_checked: { cards: 0, by_reason: {} } })
  await write("t/live-one/task.md", "visibility_not_known")
  await write("t/live-two/task.md", "desk_not_private")
  await write("t/_archive/old-one/task.md", "job_identity_unavailable")
  await write("t/_archive/old-two/task.md", "a hand-written secret")
  await write("t/_archive/linked/task.md", null)
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(result.counts.report_link_unavailable, { cards: 4, archived: 2, by_reason: { visibility_not_known: 1, desk_not_private: 1, job_identity_unavailable: 1, unrecognized: 1 }, jobs_missing: { cards: 0, archived: 0, by_reason: {}, named: [] }, not_checked: { cards: 0, by_reason: {} } })
  assert.equal(JSON.stringify(result).includes("hand-written"), false)
}))

// A done card with a report link, the way the task tools write it: the long link folded onto its own line.
const linkedCard = (job, { status = "done", updated = "2026-09-20T00:00:00.000Z", folded = true } = {}) => `---\ntitle: Linked\nstatus: ${status}\ncreated: 2026-09-19T00:00:00.000Z\nupdated: ${updated}\nfactory_report: ${folded ? ">-\n  " : ""}https://github.com/ourostack/factory/blob/reports/jobs/${job}.md\n---\n\nBody\n`

test("a done card whose linked job is not in the store is counted and named; removed only on positive delivery evidence, and what was not judged is counted by why", () => scratch(async (context) => {
  const { desk, env, base } = context
  const repo = await makeDesk(desk, { remote: REMOTE })
  const jobs = Object.fromEntries(["present", "never", "removed", "pruned", "fresh", "open", "plain", "archived", "noupdated"].map((slug) => [slug, jobOf(desk, "t", slug, REMOTE)]))
  repo.commit("2026-09-20T00:00:00Z", {
    "t/present/task.md": linkedCard(jobs.present),
    "t/never/task.md": linkedCard(jobs.never),
    "t/removed/task.md": linkedCard(jobs.removed),
    "t/pruned/task.md": linkedCard(jobs.pruned),
    "t/fresh/task.md": linkedCard(jobs.fresh, { updated: "2026-09-25T00:00:00.000Z" }),
    "t/open/task.md": linkedCard(jobs.open, { status: "processing" }),
    "t/plain/task.md": linkedCard(jobs.plain, { folded: false }),
    "t/noupdated/task.md": linkedCard(jobs.noupdated).replace(/updated: .*\n/u, ""),
    "t/_archive/archived/task.md": linkedCard(jobs.archived),
    "t/nolink/task.md": cardText({ status: "done" }),
  }, "seed")
  await setVisibility(env, "private")
  const store = path.join(base, "store")
  await addSession(context, 1, "t", "present", { remote: REMOTE })
  await addSession(context, 2, "t", "removed", { remote: REMOTE })
  publishTo(store, localFor(1, jobs.present), { deskVisibility: "private" })
  // The zz-focus-check-b shape: the jobs index names a delivered session for the job, but that session's facts hold other jobs only. A delivered job whose local
  // copy was pruned has no evidence left either. Neither is `job_removed`: when in doubt, missing.
  const root = await factoryStateRoot(env)
  await writeFile(path.join(root, "jobs-index.json"), JSON.stringify({ [jobs.never]: [`claude-code-${sessionId(1)}.json`], [jobs.pruned]: [`claude-code-${sessionId(9)}.json`] }))
  await markDelivered(env, STORE, { name: `claude-code-${sessionId(9)}.json`, publishedBlobSha: blob(9) })
  const checked = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
  assert.deepEqual(checked.counts.report_link_unavailable, {
    cards: 0, archived: 0, by_reason: {},
    jobs_missing: {
      cards: 5, archived: 1, by_reason: { job_missing: 4, job_removed: 1 },
      named: [
        { track: "t", slug: "archived", reason: "job_missing" },
        { track: "t", slug: "never", reason: "job_missing" },
        { track: "t", slug: "plain", reason: "job_missing" },
        { track: "t", slug: "pruned", reason: "job_missing" },
        { track: "t", slug: "removed", reason: "job_removed" },
      ],
    },
    not_checked: { cards: 2, by_reason: { too_fresh: 2 } },
  })
  // Without the store nothing can be said about a missing job: every card old enough is not checked, and none is missing.
  const bare = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env }).counts.report_link_unavailable
  assert.deepEqual(bare.jobs_missing, { cards: 0, archived: 0, by_reason: {}, named: [] })
  assert.deepEqual(bare.not_checked, { cards: 8, by_reason: { too_fresh: 2, no_store: 6 } })
  // A store was given but the desk's visibility is not known: the job IDs cannot be compared, which is not the same as no store.
  await writeFile(path.join(root, "visibility.json"), "{}")
  const blind = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env }).counts.report_link_unavailable
  assert.deepEqual(blind.not_checked, { cards: 8, by_reason: { too_fresh: 2, visibility_not_known: 6 } })
  await setVisibility(env, "private")
  // A store facts file this Desk cannot read may hold the missing jobs: they are not checked, while a job found is still fine.
  writeFileSync(path.join(store, "facts", "future-schema.json"), "{}")
  const unreadable = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env }).counts.report_link_unavailable
  assert.deepEqual(unreadable.jobs_missing, { cards: 0, archived: 0, by_reason: {}, named: [] })
  assert.deepEqual(unreadable.not_checked, { cards: 7, by_reason: { too_fresh: 2, store_file_unreadable: 5 } })
}))

test("focus_disagrees is copied from the receipt", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, [["t", "split"], ["t", "fine"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/split/work.md": "x\n", "t/fine/work.md": "x\n" })
  await addSession(context, 1, "t", "split", { boundBy: "focus", focusDisagrees: true })
  await addSession(context, 2, "t", "fine", { boundBy: "focus" })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(mismatchOf(result, "split").map(({ reason, detail }) => ({ reason, detail })), [{ reason: "focus_disagrees", detail: "declared_stretch_without_own_events" }])
  assert.deepEqual(reasonsOf(result, "fine"), [])
}))

test("status_unobserved fires when the card's status differs from the latest the store observed, and clears when the store catches up", () => scratch(async (context) => {
  const { desk, env, base } = context
  const remote = "https://github.com/acme/desk.git"
  const repo = await makeDesk(desk, { remote })
  repo.commit("2026-09-20T00:00:00Z", { "t/s/task.md": cardText(), "t/bad/task.md": cardText({ status: "active" }), "t/quiet/task.md": cardText({ status: "done" }), "t/loc/task.md": cardText({ status: "done" }) }, "seed")
  repo.commit("2026-09-25T10:00:00Z", { "t/s/task.md": cardText({ status: "done", updated: "2026-09-25T10:00:00.000Z" }), "t/s/work.md": "x\n", "t/bad/work.md": "x\n", "t/quiet/work.md": "x\n" })
  repo.commit("2026-09-25T10:30:00Z", { "t/loc/work.md": "x\n" })
  const root = await factoryStateRoot(env)
  await writeFile(path.join(root, "visibility.json"), JSON.stringify({ "acme/desk": { visibility: "private", checked_at: "2026-09-25T00:00:00.000Z" } }))
  const store = path.join(base, "store")
  const observed = (n, slug, status, start) => {
    const facts = localFor(n, jobOf(desk, "t", slug, remote))
    facts.jobs[0].observed = status === null ? null : { status, at: null }
    facts.session.started_at = start
    return facts
  }
  publishTo(store, observed(1, "s", "processing", "2026-09-25T08:00:00.000Z"), { deskVisibility: "private" })
  publishTo(store, observed(2, "bad", "processing", "2026-09-25T08:00:00.000Z"), { deskVisibility: "private" })
  publishTo(store, observed(3, "quiet", null, "2026-09-25T08:00:00.000Z"), { deskVisibility: "private" })
  // This machine's own session of loc is the latest observation (it is placed); another machine's, with nothing to place it by, is not.
  await addSession(context, 5, "t", "loc", { remote, status: "done" })
  publishTo(store, observed(5, "loc", "done", "2026-09-25T08:00:00.000Z"), { deskVisibility: "private" })
  const unplaced = localFor(6, jobOf(desk, "t", "loc", remote), { created: null })
  unplaced.jobs[0].observed = { status: "processing", at: null }
  publishTo(store, unplaced, { deskVisibility: "private" })
  const fires = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
  assert.ok(!reasonsOf(fires, "loc").includes("status_unobserved"), "the placed observation is the latest, however the files are ordered")
  assert.deepEqual(mismatchOf(fires, "s").map(({ reason, detail }) => ({ reason, detail })), [{ reason: "not_bound", detail: "unbound_markers_0" }, { reason: "status_unobserved", detail: "card_status_not_in_store" }])
  assert.ok(!reasonsOf(fires, "bad").includes("status_unobserved"), "an invalid status is already invalid_status")
  assert.ok(!reasonsOf(fires, "quiet").includes("status_unobserved"), "a store that observed nothing gives nothing to compare")
  assert.ok(!reasonsOf(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env }), "s").includes("status_unobserved"), "without --store there is no store to compare")
  // A later session of the job observes the card's status: the latest observation wins, so it clears.
  publishTo(store, observed(4, "s", "done", "2026-09-25T09:00:00.000Z"), { deskVisibility: "private" })
  assert.ok(!reasonsOf(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env }), "s").includes("status_unobserved"))
}))

test("a commit over a session whose receipt predates own_activity is receipt_too_old, never not_bound; mentioned says how many receipts could not say", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, ["old", "gap", "mix", "men", "host", "host2"].map((slug) => ["t", slug]))
  repo.commit("2026-09-25T08:05:00Z", { "t/men/work.md": "x\n" })
  repo.commit("2026-09-25T08:45:00Z", { "t/old/work.md": "x\n", "t/mix/work.md": "x\n" })
  repo.commit("2026-09-25T12:00:00Z", { "t/gap/work.md": "x\n", "t/mix/more.md": "x\n" })
  // Session 1's receipt predates own_activity; session 2's records its own activity (08:00 to 08:10).
  await addSession(context, 1, "t", "host", { receipt: 4 })
  await addSession(context, 2, "t", "host2", { boundBy: "focus", ownActivity: [[0, 600000]] })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(mismatchOf(result, "old").map(({ reason, detail }) => ({ reason, detail })), [{ reason: "receipt_too_old", detail: "own_activity_not_recorded_1" }])
  assert.deepEqual(reasonsOf(result, "gap"), ["not_bound"], "no session overlaps it, so none could have owned it")
  assert.deepEqual(reasonsOf(result, "mix"), ["not_bound", "receipt_too_old"], "each commit gets the reason that is true of it")
  assert.deepEqual(reasonsOf(result, "men"), [], "a recorded owner bound elsewhere mentions it, whatever an old receipt says")
  assert.deepEqual(result.counts.mentioned, got(1, { sessions: 1, sessions_not_recorded: 1 }), "a floor: one receipt could not say")
}))

test("an old-receipt session whose receipt names this desk is a captured session too old to say, even when it bound nothing; one with no desk in its receipt is not recognized", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, ["mine", "nameless", "abroad"].map((slug) => ["t", slug]))
  repo.commit("2026-09-25T08:45:00Z", { "t/mine/work.md": "x\n" })
  repo.commit("2026-09-25T09:00:00Z", { "t/nameless/work.md": "x\n" })
  repo.commit("2026-09-25T09:15:00Z", { "t/abroad/work.md": "x\n" })
  // Three sessions that bound nothing and predate own_activity, one over each commit. Only the first one's receipt names this desk; the third's names another.
  const over = (from, to) => ({ started_at: `2026-09-25T${from}:00.000Z`, ended_at: `2026-09-25T${to}:00.000Z`, derived_through: `2026-09-25T${to}:00.000Z` })
  await addSession(context, 1, "t", "x", { noJobs: true, receipt: 4, span: over("08:40", "08:50"), receiptFields: { desk_root: desk } })
  await addSession(context, 2, "t", "x", { noJobs: true, receipt: 4, span: over("08:55", "09:05") })
  await addSession(context, 3, "t", "x", { noJobs: true, receipt: 4, span: over("09:10", "09:20"), receiptFields: { desk_root: "/nonexistent/other/desk" } })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(mismatchOf(result, "mine").map(({ reason, detail }) => ({ reason, detail })), [{ reason: "receipt_too_old", detail: "own_activity_not_recorded_1" }])
  assert.deepEqual(reasonsOf(result, "nameless"), ["not_bound"], "a receipt with no desk cannot be recognized")
  assert.deepEqual(reasonsOf(result, "abroad"), ["not_bound"], "a receipt naming another desk is not this desk's")
}))

test("with no receipt recording own_activity, mentioned is not recorded, never 0", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, ["a", "b"].map((slug) => ["t", slug]))
  repo.commit("2026-09-25T08:45:00Z", { "t/a/work.md": "x\n" })
  await addSession(context, 1, "t", "b", { receipt: 4 })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(result.counts.mentioned, NOT_RECORDED_OF(1))
  const quiet = reconcile({ deskRoot: desk, since: "2026-09-01T00:00:00.000Z", until: "2026-09-02T00:00:00.000Z", env })
  assert.deepEqual(quiet.counts.mentioned, NOT_RECORDED_OF(0), "no session to say is not a measured zero")
}))

test("active_ms is the number the pipeline would publish: an interval outside the session is dropped, a job with no card time says not recorded, and a shared session splits by segments", () => scratch(async (context) => {
  const { desk, env } = context
  await standardDesk(desk, ["skew", "nocard", "far", "one", "two"].map((slug) => ["t", slug]), { remote: REMOTE })
  await setVisibility(env, "private")
  await addSession(context, 1, "t", "skew", { remote: REMOTE, span: { started_at: "2026-09-25T07:00:00.000Z" } })
  await addSession(context, 2, "t", "nocard", { remote: REMOTE, created: null })
  await addSession(context, 4, "t", "far", { remote: REMOTE, created: "2010-01-01T00:00:00.000Z" })
  // One session, two jobs: worker 0's time is split at five minutes, and the subagent interval (08:10:05, agent 0) falls in the second.
  await addSession(context, 3, "t", "one", { remote: REMOTE, agents: [0], segments: [{ start_ms: 0, end_ms: 300000 }], alsoJobs: [{ slug: "two", agents: [0], segments: [{ start_ms: 600000, end_ms: 1200000 }] }] })
  const root = await factoryStateRoot(env)
  const file = path.join(root, "outbox", "ourostack__factory", `${sessionName(1)}.json`)
  const facts = JSON.parse(readFileSync(file, "utf8"))
  // Skewed intervals: one before the session started, one after it was derived through. The pipeline drops both.
  facts.intervals.push({ kind: "turn", agent: 0, start: "2026-09-25T06:00:00.000Z", end: "2026-09-25T06:30:00.000Z" }, { kind: "turn", agent: 0, start: "2026-09-25T09:29:00.000Z", end: "2026-09-25T09:45:00.000Z" })
  writeFileSync(file, JSON.stringify(facts))
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  const active = (slug) => result.tasks.find((task) => task.slug === slug).story.map((entry) => entry.active_ms)
  assert.deepEqual(active("skew"), [got(844000)], "a legacy job with no segments keeps every interval inside the session and drops the skewed ones")
  assert.deepEqual(active("nocard"), [NOT_RECORDED], "the pipeline publishes nothing for a job whose card has no creation time")
  assert.deepEqual(active("far"), [NOT_RECORDED], "a card created more than ten years before the session has no published offset either")
  assert.deepEqual(active("one"), [got(249000)])
  assert.deepEqual(active("two"), [got(595000)])
}))

test("active_ms follows the one rule for whether a desk's timing is kept: fresh private gives a number, fresh public withholds, an expired or missing answer is not checked", () => scratch(async (context) => {
  const { desk, env } = context
  await standardDesk(desk, [["t", "w"]], { remote: REMOTE })
  await addSession(context, 1, "t", "w", { remote: REMOTE, boundBy: "focus" })
  const active = () => reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env }).tasks[0].story[0].active_ms
  const unknown = { state: "not_checked", reason: "visibility_not_known" }
  assert.deepEqual(active(), unknown, "no cached answer: it is not guessed, and the network is not asked")
  await setVisibility(env, "private")
  assert.equal(active().state, "measured")
  await setVisibility(env, "internal")
  assert.equal(active().state, "measured")
  await setVisibility(env, "public")
  assert.deepEqual(active(), { state: "withheld" })
  await setVisibility(env, "unknown")
  assert.deepEqual(active(), { state: "withheld" }, "a fresh answer of unknown is what the publisher withholds on")
  await setVisibility(env, "private", "2026-09-17T00:00:00.000Z")
  assert.deepEqual(active(), unknown, "eight days old: the publisher would ask again, so this does not guess")
  await setVisibility(env, "public", "2026-09-17T00:00:00.000Z")
  assert.deepEqual(active(), unknown)
  await setVisibility(env, "private", "2026-09-18T12:00:00.000Z")
  assert.equal(active().state, "measured", "exactly seven days is still fresh")
  const root = await factoryStateRoot(env)
  await writeFile(path.join(root, "visibility.json"), "{ not json")
  const broken = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(broken.tasks[0].story[0].active_ms, unknown)
  assert.equal(broken.warnings, undefined, "without a store the visibility file is not what this report is about")
}))

test("a desk with no remote or a remote that is not on GitHub has no visibility to ask about, so its timing is withheld", () => scratch(async (context) => {
  const { desk, env } = context
  await standardDesk(desk, [["t", "w"]])
  await addSession(context, 1, "t", "w", { boundBy: "focus" })
  assert.deepEqual(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env }).tasks[0].story[0].active_ms, { state: "withheld" }, "no remote")
}))

test("a desk on another host is withheld, whatever the cache says", () => scratch(async (context) => {
  const { desk, env } = context
  const remote = "https://gitlab.com/acme/desk.git"
  await standardDesk(desk, [["t", "w"]], { remote })
  await addSession(context, 1, "t", "w", { remote, boundBy: "focus" })
  await setVisibility(env, "private")
  assert.deepEqual(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env }).tasks[0].story[0].active_ms, { state: "withheld" })
}))

test("the publisher and reconcile agree on whether a desk's timing is kept, because both call the one rule", () => scratch(async (context) => {
  const { desk, env } = context
  await standardDesk(desk, [["t", "w"]], { remote: REMOTE })
  await addSession(context, 1, "t", "w", { remote: REMOTE, boundBy: "focus" })
  const secret = new Uint8Array(32).fill(7)
  for (const visibility of ["private", "internal", "public", "unknown"]) {
    await setVisibility(env, visibility)
    const published = toPublished(localFor(1, jobOf(desk, "t", "w", REMOTE)), { visibility: () => "public", storeVisibility: "public", deskVisibility: deskVisibilityOf("acme/desk", new Map([["acme/desk", visibility]])), machineSecret: secret }).published
    const kept = published.jobs[0].session_offset_ms !== null
    const state = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env }).tasks[0].story[0].active_ms.state
    assert.equal(state, kept ? "measured" : "withheld", visibility)
    assert.equal(deskTimingKept(visibility), kept, visibility)
  }
  // Neither the publisher, flush nor reconcile keeps a copy of the rule: each takes it from the shared module.
  const src = (name) => readFileSync(fileURLToPath(new URL(`../../../../../plugins/desk/mcp/src/factory/${name}`, import.meta.url)), "utf8")
  for (const name of ["publish.js", "flush.js", "reconcile.js"]) {
    assert.ok(!/(?:const|let) (?:PRIVATE_DESKS|GITHUB_REMOTE)\b/u.test(src(name)), `${name} declares its own copy`)
    assert.ok(src(name).includes("desk-visibility.js"), `${name} does not use the shared module`)
  }
  assert.ok(src("publish.js").includes("deskTimingKept(") && src("reconcile.js").includes("deskTimingKept(") && src("flush.js").includes("deskVisibilityOf("))
  assert.ok(src("outbox.js").includes("freshVisibility("), "the cache reader and reconcile apply the same expiry")
}))

test("status_unobserved orders observations by when each holds, so an open session's old observation does not stand in as the latest", () => scratch(async (context) => {
  const { desk, env, base } = context
  const remote = "https://github.com/acme/desk.git"
  const repo = await makeDesk(desk, { remote })
  repo.commit("2026-09-20T00:00:00Z", { "t/never/task.md": cardText(), "t/late/task.md": cardText(), "t/odd/task.md": cardText({ created: "not a date" }), "t/tie/task.md": cardText({ created: "not a date" }) }, "seed")
  // The "late" card is done, so only the right order (validating after done) can make status_unobserved fire for it.
  repo.commit("2026-09-25T10:00:00Z", { "t/never/task.md": cardText({ status: "done", updated: "2026-09-25T10:00:00.000Z" }), "t/never/work.md": "x\n", "t/late/task.md": cardText({ status: "done", updated: "2026-09-25T10:00:00.000Z" }), "t/late/work.md": "x\n", "t/odd/work.md": "x\n" })
  repo.commit("2026-09-25T10:01:00Z", { "t/tie/work.md": "x\n" })
  const root = await factoryStateRoot(env)
  await writeFile(path.join(root, "visibility.json"), JSON.stringify({ "acme/desk": { visibility: "private", checked_at: "2026-09-25T00:00:00.000Z" } }))
  const store = path.join(base, "store")
  const session = (n, slug, observed, span) => {
    const facts = localFor(n, jobOf(desk, "t", slug, remote))
    facts.jobs[0].observed = observed
    Object.assign(facts.session, span)
    return facts
  }
  // This machine's open session: derived locally through 09-26, but its published file stops at 09-24 12:00 and saw the card drafting.
  const open = { started_at: "2026-09-24T00:00:00.000Z", ended_at: null, derived_through: "2026-09-26T00:00:00.000Z" }
  await addSession(context, 7, "t", "never", { remote, status: "drafting", span: open })
  publishTo(store, session(7, "never", { status: "drafting", at: null }, { ...open, derived_through: "2026-09-24T12:00:00.000Z" }), { deskVisibility: "private" })
  // A short session that ended at 09-25 08:01 and was derived again after the card went done at 10:00: its terminal observation holds from 10:00.
  publishTo(store, session(8, "never", { status: "done", at: "2026-09-25T10:00:00.000Z" }, { started_at: "2026-09-25T08:00:00.000Z", ended_at: "2026-09-25T08:01:00.000Z", derived_through: "2026-09-25T08:01:00.000Z" }), { deskVisibility: "private" })
  // The other way round: the card moved on after a terminal observation that a later published file saw replaced.
  publishTo(store, session(9, "late", { status: "done", at: "2026-09-21T00:00:00.000Z" }, { started_at: "2026-09-20T22:00:00.000Z", ended_at: "2026-09-20T23:00:00.000Z", derived_through: "2026-09-20T23:00:00.000Z" }), { deskVisibility: "private" })
  publishTo(store, session(10, "late", { status: "validating", at: null }, { started_at: "2026-09-25T08:00:00.000Z", ended_at: "2026-09-25T09:00:00.000Z", derived_through: "2026-09-25T09:00:00.000Z" }), { deskVisibility: "private" })
  // A card whose created cannot be read places no observation from another machine.
  publishTo(store, session(11, "odd", { status: "done", at: "2026-09-21T00:00:00.000Z" }, {}), { deskVisibility: "private" })
  // Two unplaced observations that disagree: neither is known to be the latest.
  publishTo(store, session(12, "tie", { status: "done", at: "2026-09-21T00:00:00.000Z" }, {}), { deskVisibility: "private" })
  publishTo(store, session(13, "tie", { status: "validating", at: null }, {}), { deskVisibility: "private" })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: store, env })
  assert.ok(!reasonsOf(result, "never").includes("status_unobserved"), "the card is done and the store's latest observation is done")
  assert.ok(reasonsOf(result, "late").includes("status_unobserved"), "the latest observation (validating) is not the card's done; the reverse order would hide it")
  assert.ok(reasonsOf(result, "odd").includes("status_unobserved"), "an unplaced observation is still the only one, and it differs")
  assert.ok(!reasonsOf(result, "tie").includes("status_unobserved"), "tied observations that disagree are not a mismatch")
  assert.deepEqual(result.counts.status_unobserved, got(2, { not_checked: 1, reason: "observations_unordered" }), "the tie is counted as not checked")
}))

test("status_unobserved says not_checked with no store, and counts what it found with one", () => scratch(async (context) => {
  const { desk, env, base } = context
  const repo = await standardDesk(desk, [["t", "a"]])
  repo.commit("2026-09-25T10:00:00Z", { "t/a/work.md": "x\n" })
  assert.deepEqual(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env }).counts.status_unobserved, { state: "not_checked" })
  assert.deepEqual(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, storeDir: path.join(base, "nostore"), env }).counts.status_unobserved, got(0))
}))

test("a Desk-Tidy trailer is read as git reads trailers: any case, and only in the last paragraph on its own", () => scratch(async ({ desk, env }) => {
  const repo = await standardDesk(desk, ["upper", "prose", "later"].map((slug) => ["t", slug]))
  repo.commit("2026-09-25T10:00:00Z", { "t/upper/doc.md": "x\n" }, "cleanup\n\ndesk-tidy: TRUE")
  repo.commit("2026-09-25T11:00:00Z", { "t/prose/doc.md": "x\n" }, "cleanup\n\nDesk-Tidy: true is how a tidy is marked")
  repo.commit("2026-09-25T12:00:00Z", { "t/later/doc.md": "x\n" }, "cleanup\n\nDesk-Tidy: true\n\nand then some prose")
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(result.housekeeping_cards.map((card) => card.slug), ["upper"])
  assert.deepEqual(result.tasks.map((task) => task.slug), ["later", "prose"])
}))

test("a receipt holding the binder's full own-activity list was cut: a later commit while it ran is own_activity_cut, never not_bound", () => scratch(async (context) => {
  const { desk, env } = context
  const repo = await standardDesk(desk, ["late", "early", "host", "short", "host2"].map((slug) => ["t", slug]))
  repo.commit("2026-09-25T08:05:02Z", { "t/early/work.md": "x\n" })
  repo.commit("2026-09-25T09:00:00Z", { "t/late/work.md": "x\n" })
  repo.commit("2026-09-25T11:30:00Z", { "t/short/work.md": "x\n" })
  const over = { started_at: "2026-09-25T08:00:00.000Z", ended_at: "2026-09-25T10:00:00.000Z", derived_through: "2026-09-25T10:00:00.000Z" }
  // 500 one-second spans, one every three seconds from the start: the list ends at 08:24:58, while the session runs to 10:00.
  const full = Array.from({ length: OWN_ACTIVITY_SPANS }, (_, index) => [index * 3000, index * 3000 + 1000])
  await addSession(context, 1, "t", "host", { boundBy: "focus", ownActivity: full, span: over })
  // A list one span short of the cap is whole: past it, nothing was cut.
  const later = { started_at: "2026-09-25T11:00:00.000Z", ended_at: "2026-09-25T12:00:00.000Z", derived_through: "2026-09-25T12:00:00.000Z" }
  await addSession(context, 2, "t", "host2", { boundBy: "focus", ownActivity: full.slice(1), span: later })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(mismatchOf(result, "late").map(({ reason, detail }) => ({ reason, detail })), [{ reason: "own_activity_cut", detail: "sessions_1" }])
  assert.deepEqual(reasonsOf(result, "early"), ["not_bound"], "inside the kept list's reach, a gap is still owned by no one")
  assert.deepEqual(reasonsOf(result, "short"), ["not_bound"], "a list below the cap was not cut")
}))

test("a stale receipt says whether a sweep will fix it: with its marker it is binding_version, and an orphan names why the orphan pass will or will not", () => scratch(async (context) => {
  const { base, desk, env } = context
  const repo = await standardDesk(desk, ["marked", "routeless", "waiting", "hung", "codex", "crew", "declared"].map((slug) => ["t", slug]))
  for (const slug of ["marked", "routeless", "waiting", "hung", "codex", "crew", "declared"]) repo.commit("2026-09-25T09:00:00Z", { [`t/${slug}/work.md`]: "x\n" })
  const crewDesk = path.join(base, "crew-desk")
  await mkdir(path.join(crewDesk, "desks", "alice"), { recursive: true })
  const declaredDesk = path.join(base, "declared-desk")
  await mkdir(path.join(declaredDesk, "_meta"), { recursive: true })
  await writeFile(path.join(declaredDesk, "_meta", "factory.json"), JSON.stringify({ schema_version: 1, store: STORE }))
  await addSession(context, 1, "t", "marked", { receipt: 4 })
  await addSession(context, 2, "t", "routeless", { receipt: 4, marker: false, receiptFields: { desk_root: desk } })
  await addSession(context, 3, "t", "waiting", { receipt: 4, marker: false })
  const { name: hungName } = await addSession(context, 4, "t", "hung", { receipt: 4, marker: false })
  await addSession(context, 5, "t", "codex", { receipt: 4, marker: false, host: "codex-cli" })
  await addSession(context, 6, "t", "crew", { receipt: 4, marker: false, receiptFields: { desk_root: crewDesk } })
  await addSession(context, 7, "t", "declared", { receipt: 3, marker: false, receiptFields: { desk_root: declaredDesk } })
  await writeStatus(env, { orphans: { started_at: NOW, hung: { [hungName]: { strikes: ORPHAN_HUNG_STRIKES, version: ownVersion() } } } })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  const detail = (slug) => mismatchOf(result, slug).map(({ reason, detail: code }) => `${reason}:${code}`)
  assert.deepEqual(detail("marked"), ["stale_binding:binding_version_4"], "the next sweep derives it again")
  assert.deepEqual(detail("routeless"), ["stale_binding:orphan_route_unknown"], "its desk does not declare the store, so no pass rebuilds it")
  assert.deepEqual(detail("waiting"), ["stale_binding:orphan_binding_version_4"], "the pass may still rebuild it")
  assert.deepEqual(detail("hung"), ["stale_binding:orphan_derive_failed"])
  assert.deepEqual(detail("codex"), ["stale_binding:orphan_host_not_rebuilt"])
  assert.deepEqual(detail("crew"), ["stale_binding:orphan_crew_desk"])
  assert.deepEqual(detail("declared"), ["stale_binding:orphan_binding_version_3"], "a desk that declares the store can be rebuilt")
  await writeStatus(env, { orphans: { started_at: NOW, hung: { [hungName]: { strikes: ORPHAN_HUNG_STRIKES, version: "0.0.1" } } } })
  assert.deepEqual(mismatchOf(reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env }), "hung").map(({ detail: code }) => code), ["orphan_binding_version_4"], "strikes under another Desk version do not freeze it")
}))

// Every reason in the fixed vocabulary must have been reached by a test in this file. Only a whole-file run can say, so a name or skip filter skips it.
after(() => {
  if ([...process.execArgv, ...process.argv].some((arg) => /test-(?:name|skip)-pattern/u.test(arg))) return
  assert.deepEqual(RECONCILE_REASONS.filter((reason) => !REACHED.has(reason)), [], "reasons no test reached")
})

test("a receipt from a re-derive bump that changed no binding is current: its binding and measures count, and it is not stale", () => scratch(async (context) => {
  assert.ok(BINDING_RULES_VERSION < BINDING_VERSION, "this test needs a re-derive bump above the binding rules")
  const { desk, env } = context
  await standardDesk(desk, [["t", "kept"]])
  await addSession(context, 1, "t", "kept", { boundBy: "focus", receipt: BINDING_RULES_VERSION, receiptFields: { segments_capped_ms: 7, repo_unresolved: 0 } })
  const result = reconcile({ deskRoot: desk, since: SINCE, until: UNTIL, env })
  assert.deepEqual(result.sessions.map(({ segments_capped_ms: capped }) => capped), [got(7)])
  assert.equal(result.mismatches.some((item) => item.reason === "stale_binding"), false)
  assert.deepEqual(result.counts.bound_by, { focus: 1, inferred: 0, subagent_only: 0, not_recorded: 0 })
}))

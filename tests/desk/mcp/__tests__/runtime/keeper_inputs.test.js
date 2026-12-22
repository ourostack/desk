import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import { removeTree } from "../_remove_tree.js"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { readKeeperInputs } from "../../../../../plugins/desk/mcp/src/runtime/keeper-inputs.js"
import { createHash } from "node:crypto"

const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const NOW = Date.parse("2026-11-29T12:00:00Z")
const TABLE = (rows) => `\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n${rows.map(([id, dep, state]) => `| ${id} | ${dep} | — | ${state} | — |`).join("\n")}\n`
const card = (root, track, slug, { fm = "status: active", body = "" } = {}) => {
  const dir = path.join(root, track, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "task.md"), `---\n${fm}\n---\n${body}`)
  return path.join(dir, "task.md")
}
const read = (desks, extra = {}) => readKeeperInputs({ desks, now: NOW, ...extra })
const only = (inputs, slug) => inputs.cards.find((c) => c.card.endsWith(`/${slug}`))

test("reconciliation metadata is opt-in and binds the full raw card and source-relative path", () => {
  const root = scratch("ki-reconcile-")
  const raw = "---\nstatus: processing\n---\n\n**Next step:** build\n"
  const file = card(path.join(root, "desks", "peer"), "work", "repair")
  writeFileSync(file, raw)
  assert.equal(only(read([root]), "repair").reconcile, undefined)
  const metadata = only(read([root], { includeReconcile: true }), "repair").reconcile
  assert.deepEqual(metadata, { revision: createHash("sha256").update(raw).digest("hex"), nudge: true, source: root, relative: "desks/peer/work/repair/task.md" })
  writeFileSync(file, raw.replace("build", "finish"))
  assert.notEqual(only(read([root], { includeReconcile: true }), "repair").reconcile.revision, metadata.revision)
})

test("focused reconciliation reads only selected card bodies, including nested desks", () => {
  const root = scratch("ki-selected-")
  card(root, "work", "unrelated")
  const selected = card(path.join(root, "desks", "peer"), "work", "repair")
  card(path.join(root, "desks", "peer"), "work", "also-unrelated")
  const reads = []
  const inputs = read([root], {
    includeReconcile: true, files: new Set([selected]),
    readFile: (file) => { reads.push(file); return { text: "---\nstatus: processing\n---\n**Next step:** go\n", truncated: false } },
  })
  assert.deepEqual(reads, [selected])
  assert.deepEqual(inputs.cards.map((item) => [item.desk, item.card]), [["peer", "work/repair"]])
  assert.equal(inputs.cards[0].reconcile.relative, "desks/peer/work/repair/task.md")
})

test("a step-less open card with a Next step is unfinished work, whatever any session is doing", () => {
  const root = scratch("ki-")
  card(root, "work", "x", { body: "\n**Next step:** wire the reader\n" })
  card(root, "work", "plain", { body: "\nnothing planned\n" })
  card(root, "work", "blank", { body: "\n**Next step:**   \n" })
  const inputs = read([root])
  assert.equal(inputs.inputs, "read")
  assert.equal(inputs.at, NOW)
  assert.deepEqual(inputs.sources.map((s) => [s.state, s.cards]), [["ok", 3]])
  assert.equal(only(inputs, "blank").work, "none")
  assert.deepEqual([only(inputs, "x").work, only(inputs, "x").rest], ["next_step", null])
  assert.equal(only(inputs, "plain").work, "none")
})

test("a steps table decides: a ready step is work; fully blocked or delivered is none", () => {
  const root = scratch("ki-")
  card(root, "t", "ready", { body: TABLE([["a", "—", "delivered"], ["b", "a", "pending"]]) })
  card(root, "t", "blocked", { body: TABLE([["a", "—", "blocked"], ["b", "a", "pending"]]) })
  card(root, "t", "delivered", { body: TABLE([["a", "—", "delivered"]]) })
  const inputs = read([root])
  assert.deepEqual([only(inputs, "ready").work, only(inputs, "ready").ready], ["ready_steps", ["b"]])
  assert.equal(only(inputs, "blocked").work, "none")
  assert.equal(only(inputs, "delivered").work, "none")
})

test("each rest reason is recorded on the card; a past dated blocker is not one", () => {
  const root = scratch("ki-")
  const next = "\n**Next step:** go\n"
  card(root, "r", "done", { fm: "status: done", body: next })
  card(root, "r", "nudge", { fm: "status: active\nnudge: false", body: next })
  card(root, "r", "collab", { fm: "status: collaborating", body: next })
  card(root, "r", "future", { body: `${next}\n## Blocker\n\nWaiting on Ari's approval until 2026-12-05\n` })
  card(root, "r", "past", { body: `${next}\n## Blocker\n\nWaiting on Ari's approval until 2026-11-01\n` })
  card(root, "_archive", "old", { body: next })
  const inputs = read([root])
  for (const slug of ["done", "nudge", "collab", "future"]) assert.match(only(inputs, slug).rest, /\w/u, slug)
  assert.equal(only(inputs, "past").rest, null)
  assert.equal(inputs.cards.some((c) => c.card.includes("_archive")), false)
})

test("a card the reader cannot judge is unknown with a reason, never none", () => {
  const root = scratch("ki-")
  card(root, "u", "big", { body: `\n**Next step:** x\n${"y".repeat(70_000)}\n` })
  card(root, "u", "table", { body: "\n## Steps\n\nno table here\n" })
  card(root, "u", "yaml", { fm: "status: [unclosed", body: "\n**Next step:** x\n" })
  const inputs = read([root])
  for (const slug of ["big", "table", "yaml"]) {
    const c = only(inputs, slug)
    assert.equal(c.work, "unknown", slug)
    assert.match(c.partial, /\w/u, slug)
  }
})

test("an unconfigured, missing, unreadable or throwing root never reads as empty; an empty readable root is ok", () => {
  assert.equal(read([]).inputs, "unconfigured")
  assert.deepEqual(read([]).sources, [])
  const base = scratch("ki-")
  const file = path.join(base, "file")
  writeFileSync(file, "x")
  const empty = path.join(base, "empty")
  mkdirSync(empty)
  const inputs = read([path.join(base, "missing"), file, empty])
  assert.deepEqual(inputs.sources.map((s) => s.state), ["unavailable", "unavailable", "ok"])
  assert.equal(inputs.sources[2].cards, 0)
  const thrown = read([empty], { readDir: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }) } })
  assert.equal(thrown.sources[0].state, "unavailable")
  assert.match(thrown.sources[0].reason, /denied|EACCES/u)
  assert.deepEqual(thrown.cards, [])
})

test("a card whose read fails makes the source partial and the card unknown", () => {
  const root = scratch("ki-")
  card(root, "p", "good", { body: "\n**Next step:** x\n" })
  const bad = card(root, "p", "bad", { body: "\n**Next step:** x\n" })
  const inputs = read([root], { readFile: (file, limit) => { if (file === bad) throw Object.assign(new Error("nope"), { code: "EACCES" }); return { text: "---\nstatus: active\n---\n**Next step:** x\n", truncated: false } } })
  assert.equal(inputs.sources[0].state, "partial")
  assert.equal(only(inputs, "bad").work, "unknown")
  assert.equal(only(inputs, "good").work, "next_step")
})

test("an old unchanged card is read exactly like a fresh one", () => {
  const root = scratch("ki-")
  const file = card(root, "o", "x", { body: "\n**Next step:** x\n" })
  const before = read([root])
  const old = new Date("2020-01-01T00:00:00Z")
  utimesSync(file, old, old)
  assert.deepEqual(read([root]).cards, before.cards)
})

test("nested desks are read with their alias; a track-less folder and underscore folders are skipped", () => {
  const root = scratch("ki-")
  card(root, "t", "a", { body: "\n**Next step:** x\n" })
  card(path.join(root, "desks", "work"), "t", "a", { body: "\n**Next step:** x\n" })
  mkdirSync(path.join(root, "_meta", "x"), { recursive: true })
  mkdirSync(path.join(root, "t", "empty"), { recursive: true })
  const inputs = read([root])
  assert.deepEqual(inputs.cards.map((c) => [c.desk, c.card]).sort(), [[path.basename(root), "t/a"], ["work", "t/a"]])
})

test("a track or desk folder that cannot be listed makes the source partial, not empty", () => {
  const root = scratch("ki-")
  card(root, "work", "x", { body: "\n**Next step:** go\n" })
  card(root, "locked", "y")
  mkdirSync(path.join(root, "desks", "peer", "t"), { recursive: true })
  const real = (dir) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  const readDir = (dir) => {
    if (dir.endsWith("locked")) throw Object.assign(new Error("denied"), { code: "EACCES" })
    if (dir.endsWith(path.join("desks", "peer"))) throw Object.assign(new Error("denied"), { code: "EACCES" })
    return real(dir)
  }
  const inputs = read([root], { readDir })
  assert.equal(inputs.sources[0].state, "partial")
  assert.match(inputs.sources[0].reason, /locked.*EACCES/u)
  assert.equal(only(inputs, "x").work, "next_step")
})

test("2045-R1: every card carries the root it was read from, so same-named roots stay distinct", () => {
  const a = path.join(scratch("ki-"), "d")
  const b = path.join(scratch("ki-"), "d")
  card(a, "work", "x", { body: "\n**Next step:** go\n" })
  card(b, "work", "x", { body: "\n**Next step:** go\n" })
  const inputs = read([a, b])
  assert.deepEqual(inputs.cards.map((c) => [c.desk, c.root]), [["d", a], ["d", b]])
})

test("2045-R3: an in-progress step nothing is ready behind is resumable work, with its ids", () => {
  const root = scratch("ki-")
  card(root, "t", "orphan", { body: TABLE([["a", "—", "delivered"], ["b", "a", "in progress"]]) })
  card(root, "t", "review", { body: TABLE([["a", "—", "in review"]]) })
  const inputs = read([root])
  assert.deepEqual([only(inputs, "orphan").work, only(inputs, "orphan").in_progress], ["in_progress_steps", ["b"]])
  assert.equal(only(inputs, "review").work, "none")
})

test("2045-R4: a wrapped Next step paragraph is found, one inside a fence is not", () => {
  const root = scratch("ki-")
  card(root, "t", "wrapped", { body: "\n**Next step:**\nwire the reader\n" })
  card(root, "t", "fenced", { body: "\n```\n**Next step:** x\n```\n" })
  const inputs = read([root])
  assert.equal(only(inputs, "wrapped").work, "next_step")
  assert.equal(only(inputs, "fenced").work, "none")
})

test("2045-R5: frontmatter that never closes is unknown, not an empty card", () => {
  const root = scratch("ki-")
  mkdirSync(path.join(root, "t", "cut"), { recursive: true })
  writeFileSync(path.join(root, "t", "cut", "task.md"), "---\nstatus: active\n")
  const inputs = read([root])
  assert.equal(only(inputs, "cut").work, "unknown")
  assert.equal(inputs.sources[0].state, "partial")
})

test("a card with no status is judged by its work, and a desks folder that cannot be listed makes the source partial", () => {
  const root = scratch("ki-")
  card(root, "t", "bare", { fm: "title: x", body: "\n**Next step:** go\n" })
  const real = (dir) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  const readDir = (dir) => {
    if (path.basename(dir) === "desks") throw Object.assign(new Error("denied"), { code: "EACCES" })
    return real(dir)
  }
  const inputs = read([root], { readDir })
  assert.equal(only(inputs, "bare").status, "unknown")
  assert.equal(only(inputs, "bare").work, "next_step")
  assert.equal(inputs.sources[0].state, "partial")
  assert.match(inputs.sources[0].reason, /desks.*EACCES/u)
})

test("2045-R9: the reader takes its Next-step paragraph from a module with no imports, not the redacting task listing", async () => {
  const { readFileSync } = await import("node:fs")
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8")
  assert.doesNotMatch(read("../../../../../plugins/desk/mcp/src/desk/card-text.js"), /^import /mu)
  assert.doesNotMatch(read("../../../../../plugins/desk/mcp/src/runtime/keeper-inputs.js"), /active-tasks/u)
})

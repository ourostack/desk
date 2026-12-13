import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import fs, { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { removeTree } from "../_remove_tree.js"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { endingsDir, progressOf, readEndings } from "../../../../../plugins/desk/mcp/src/runtime/outcomes.js"

const PR1 = "https://github.com/ourostack/desk/pull/1"
const PR2 = "https://github.com/ourostack/desk/pull/2"
const done = (card, shipped, at = "2026-11-26T10:00:00Z", session = "s") => ({ session, host: "copilot", card, at, ending: { kind: "done", shipped } })
const lookup = (url) => ({ [PR1]: { merged: true, mergedAt: "2026-11-26T11:00:00Z" }, [PR2]: { merged: false, mergedAt: null } })[url] ?? null

test("a merged pull request counts, once, however often it is claimed", () => {
  const r = progressOf({ card: "t/c", endings: [done("t/c", PR1), done("t/c", PR1)], lookup })
  assert.equal(r.count, 1)
})

test("gaming: an unmerged pull request, an unknown one, a bare sha and another card's pull request add nothing", () => {
  const r = progressOf({ card: "t/c", endings: [done("t/c", PR2), done("t/c", "https://github.com/ourostack/desk/pull/9"), done("t/c", "abcdef1"), done("t/other", PR1)], lookup })
  assert.equal(r.count, 0)
  assert.equal(r.unverified.length, 3)
})

test("gaming: waiting, blocked, no-ready-work endings, messages and busy never count", () => {
  const endings = [{ card: "t/c", ending: { kind: "waiting", on: "ci" } }, { card: "t/c", ending: { kind: "no_ready_work", checked: "x" } }, { card: "t/c", ending: { kind: "unverified" } }]
  assert.equal(progressOf({ card: "t/c", endings, lookup, messages: 500, commits: 50, busy: true }).count, 0)
})

test("an acceptance check counts only as passed on a named version", () => {
  const acceptance = [{ card: "t/c", check: "smoke", version: "v1.2.0", passed: true }, { card: "t/c", check: "smoke", version: "", passed: true }, { card: "t/c", check: "smoke", version: "v1.2.0", passed: false }]
  const r = progressOf({ card: "t/c", acceptance, lookup })
  assert.equal(r.count, 1)
  assert.equal(r.shipped[0].ref, "smoke@v1.2.0")
})

test("readEndings skips damaged, malformed, or mismatched lines and orders valid entries by time", () => {
  const dir = scratch("endings-")
  const valid = (card, at, ending, extra = {}) => JSON.stringify({ session: "a", host: "copilot", card, at, ending, ...extra })
  const lines = [
    valid("b", "2026-11-26T10:02:00.000Z", { kind: "done", shipped: PR1, fixes: "CI" }, { card_status: "processing" }),
    "not json",
    "null",
    "5",
    "[]",
    JSON.stringify({ at: "2026-11-26T10:03:00.000Z", card: "forged-no-session", ending: { kind: "done", shipped: PR1 } }),
    JSON.stringify({ session: "other", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "forged-session", ending: { kind: "done", shipped: PR1 } }),
    JSON.stringify({ session: "a", host: "attacker", at: "2026-11-26T10:03:00.000Z", card: "forged-host", ending: { kind: "done", shipped: PR1 } }),
    JSON.stringify({ session: "a", host: "copilot", at: "not-a-date", card: "bad-date", ending: { kind: "done", shipped: PR1 } }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-99-99T00:00:00Z", card: "bad-cal", ending: { kind: "done", shipped: PR1 } }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "   ", ending: { kind: "done", shipped: PR1 } }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "bad-status", card_status: 42, ending: { kind: "done", shipped: PR1 } }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "bad-ending-arr", ending: [] }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "bad-ending-null", ending: null }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "bad-kind", ending: { kind: "made_up" } }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "bad-done", ending: { kind: "done", shipped: "" } }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "bad-fixes", ending: { kind: "done", shipped: PR1, fixes: " " } }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "bad-wait", ending: { kind: "waiting", on: "ci", wake: "w", expires: "soon", blocks: "m" } }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "bad-block", ending: { kind: "blocked", on: "Ari" } }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "bad-nrw", ending: { kind: "no_ready_work", checked: "" } }),
    JSON.stringify({ session: "a", host: "copilot", at: "2026-11-26T10:03:00.000Z", card: "bad-unv", ending: { kind: "unverified", why: 5 } }),
    valid("a", "2026-11-26T10:01:00.000Z", { kind: "no_ready_work", checked: "roadmap ready list" }, { card_status: null }),
    valid("c", "2026-11-26T10:04:00.000Z", { kind: "waiting", on: "CI", wake: "w1", expires: "2026-11-27T10:04:00.000Z", blocks: "merge" }),
    valid("d", "2026-11-26T10:05:00.000Z", { kind: "blocked", on: "Ari", resume: "approve rollout" }),
    valid("e", "2026-11-26T10:06:00.000Z", { kind: "unverified", why: "exhausted" }),
  ]
  writeFileSync(path.join(dir, "a.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 })
  writeFileSync(path.join(dir, "bad space.jsonl"), `${JSON.stringify({ session: "bad space", host: "headless", card: "x", at: "2026-11-26T10:00:00Z", ending: { kind: "done", shipped: PR1 } })}\n`, { mode: 0o600 })
  assert.deepEqual(readEndings(dir).map((e) => e.card), ["a", "b", "c", "d", "e"])
  assert.deepEqual(readEndings(dir, { platform: "win32" }).map((e) => e.card), ["a", "b", "c", "d", "e"])
})

test("endingsDir follows XDG_STATE_HOME when absolute and HOME otherwise", () => {
  assert.equal(endingsDir({ HOME: "/h", XDG_STATE_HOME: "/x" }), path.join("/x", "ouroboros-skills", "desk", "turn-ends"))
  assert.equal(endingsDir({ HOME: "/h", XDG_STATE_HOME: "rel" }), path.join("/h", ".local", "state", "ouroboros-skills", "desk", "turn-ends"))
})

// A stand-in `gh` that answers `pr view` from the PR number in the URL: 1 merged, 2 open, anything else fails.
function withFakeGh(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), "fakegh-"))
  mkdirSync(dir, { recursive: true })
  const gh = path.join(dir, "gh")
  writeFileSync(gh, `#!/bin/sh\ncase "$3" in\n*/pull/1) printf 'MERGED\\t2026-11-26T11:00:00Z\\n';;\n*/pull/2) printf 'OPEN\\t\\n';;\n*) exit 1;;\nesac\n`)
  chmodSync(gh, 0o755)
  const before = process.env.PATH
  process.env.PATH = `${dir}${path.delimiter}${before}`
  return Promise.resolve(fn()).finally(() => { process.env.PATH = before })
}

test("drains progress counts only what GitHub confirms merged, through the real lookup", { skip: process.platform === "win32" }, async () => {
  const state = scratch("state-")
  const dir = path.join(state, "ouroboros-skills", "desk", "turn-ends")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  writeFileSync(path.join(dir, "s.jsonl"), [done("t/c", PR1), done("t/c", PR2), done("t/c", "https://github.com/ourostack/desk/pull/3"), done("t/c", "not a url")].map((e) => JSON.stringify(e)).join("\n"), { mode: 0o600 })
  const run = async (argv) => {
    const out = []; const err = []
    const io = { stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => err.push(t) } }
    const code = await runDrainsCli({ argv, script: "drains", io, env: { ...process.env, XDG_STATE_HOME: state } })
    return { code, out: out.join(""), err: err.join("") }
  }
  await withFakeGh(async () => {
    const ok = await run(["progress", "--card", "t/c"])
    assert.equal(ok.code, 0)
    assert.match(ok.out, /1 shipped, 3 claimed but not confirmed/)
    const none = await run(["progress", "--card", " "])
    assert.notEqual(none.code, 0)
    assert.match(none.err + none.out, /no card was given/)
  })
})

test("odd endings and acceptance records are judged, never trusted", () => {
  const e = (ending, card = "c") => ({ at: "2026-11-26T11:00:00Z", card, ending })
  assert.equal(endingsDir({ HOME: "/h", XDG_STATE_HOME: "rel" }), path.join("/h", ".local", "state", "ouroboros-skills", "desk", "turn-ends"))
  assert.deepEqual(readEndings(path.join(tmpdir(), "no-such-endings-dir")), [])
  assert.ok(endingsDir().endsWith(path.join("desk", "turn-ends")))
  assert.ok(endingsDir({}).endsWith(path.join("desk", "turn-ends")))
  const r = progressOf({ card: "c", lookup: () => null, endings: [{ card: "c" }, e({ kind: "waiting" }), e({ kind: "done" })], acceptance: [{ card: "z" }, { card: "c", passed: true, check: "x", version: "v1" }, { card: "c", passed: true, check: "x", version: "v2", at: "t" }, { card: "c", passed: true, check: "", version: "v" }, { card: "c", passed: true, check: "x", version: "" }, { card: "c", passed: false }, { card: "c", passed: true, check: 5, version: "v" }, { card: "c", passed: true, check: "x", version: 5 }] })
  assert.equal(r.count, 2)
  assert.equal(r.unverified.length, 6)
})

const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

// Issue #2063: only a ledger directory that was never created reads as empty; any other read failure must say so.
test("readEndings fails loudly when the ledger cannot be read, and stays empty only when it was never created", () => {
  const root = scratch("endings-err-")
  const file = path.join(root, "a-file")
  writeFileSync(file, "x")
  assert.deepEqual(readEndings(path.join(root, "never-created")), [])
  const unreadable = (e) => e.shape?.code === "turn-end-ledger-unreadable" && e.shape?.exit === 1 && e.message.includes("cannot be read")
  assert.throws(() => readEndings(path.join(file, "turn-ends")), unreadable)
  assert.throws(() => readEndings(path.join(file, "a", "b", "turn-ends")), unreadable)
  assert.throws(() => readEndings(file), unreadable)
  const dir = path.join(root, "ledger")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  mkdirSync(path.join(dir, "s.jsonl"), { recursive: true, mode: 0o700 })
  assert.throws(() => readEndings(dir), (e) => unreadable(e) && /EISDIR/.test(e.message))
})

// Windows reports a path through a file as ENOENT; POSIX says ENOTDIR directly, so the fallback is reached here by faulting only the named reads.
const errno = (code) => Object.assign(new Error(`${code} injected`), { code })
const faulted = (t, { lstat, readdir, stat }) => {
  const realLstat = fs.lstatSync
  const realReaddir = fs.readdirSync
  const realStat = fs.statSync
  t.mock.method(fs, "lstatSync", (target, ...rest) => { const code = lstat?.(String(target)); if (code) throw errno(code); return realLstat(target, ...rest) })
  t.mock.method(fs, "readdirSync", (target, ...rest) => { const code = readdir?.(String(target)); if (code) throw errno(code); return realReaddir(target, ...rest) })
  t.mock.method(fs, "statSync", (target, ...rest) => { const code = stat?.(String(target)); if (code) throw errno(code); return realStat(target, ...rest) })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
}

test("readEndings still fails visibly when a platform reports a path through a file as ENOENT", (t) => {
  const root = scratch("endings-enoent-")
  const file = path.join(root, "a-file")
  writeFileSync(file, "x")
  const target = path.join(file, "turn-ends")
  faulted(t, { lstat: (p) => (p === target ? "ENOENT" : undefined), stat: (p) => (p === target ? "ENOENT" : undefined) })
  assert.throws(() => readEndings(target), (e) => e.shape?.code === "turn-end-ledger-unreadable" && e.shape?.exit === 1 && /ENOTDIR/.test(e.message) && e.message.includes(target))
})

test("readEndings keeps the real error when the path cannot be inspected, and is empty only when nothing on the path exists", (t) => {
  const root = scratch("endings-inspect-")
  const target = path.join(root, "x", "turn-ends")
  faulted(t, { lstat: (p) => (p === target ? "ENOENT" : undefined), stat: (p) => (p === target ? "ENOENT" : p === path.dirname(target) ? "EACCES" : undefined) })
  assert.throws(() => readEndings(target), (e) => e.shape?.code === "turn-end-ledger-unreadable" && /EACCES/.test(e.message))
  t.mock.restoreAll()
  faulted(t, { lstat: (p) => (p === target ? "ENOENT" : undefined), stat: () => "ENOENT" })
  assert.deepEqual(readEndings(target), [])
})

test("readEndings handles mid-read races and unreadable entries explicitly", (t) => {
  const root = scratch("endings-vanish-")
  faulted(t, { readdir: (p) => (p === root ? "ENOENT" : undefined) })
  assert.deepEqual(readEndings(root), [])
  t.mock.restoreAll()
  faulted(t, { readdir: (p) => (p === root ? "EACCES" : undefined) })
  assert.throws(() => readEndings(root), (e) => e.shape?.code === "turn-end-ledger-unreadable" && /EACCES/.test(e.message))
  t.mock.restoreAll()
  const filePath = path.join(root, "s.jsonl")
  writeFileSync(filePath, `${JSON.stringify(done("t/c", PR1))}\n`, { mode: 0o600 })
  faulted(t, { lstat: (p) => (p === filePath ? "EACCES" : undefined) })
  assert.throws(() => readEndings(root), (e) => e.shape?.code === "turn-end-ledger-unreadable" && /EACCES/.test(e.message))
})

// Issue #2067: reject symlinked/junctioned ledger folders across platforms (junctions require no elevation on Windows).
test("readEndings rejects a symlinked or junctioned ledger folder across platforms", () => {
  const root = scratch("endings-linkdir-")
  const target = path.join(root, "real")
  mkdirSync(target, { mode: 0o700 })
  const link = path.join(root, "link")
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir")
  assert.throws(() => readEndings(link), (e) => e.shape?.code === "turn-end-ledger-untrusted" && e.shape?.exit === 1 && /symbolic link/.test(e.message))
})

test("readEndings rejects untrusted POSIX directory/file modes, wrong owners, symlinked files, FIFOs, and unreadable files", { skip: process.platform === "win32" }, () => {
  const untrusted = (re) => (e) => e.shape?.code === "turn-end-ledger-untrusted" && e.shape?.exit === 1 && re.test(e.message)
  const dir = scratch("endings-posix-")
  const file = path.join(dir, "s.jsonl")
  writeFileSync(file, `${JSON.stringify(done("t/c", PR1))}\n`, { mode: 0o600 })

  // Group/world-writable directory
  chmodSync(dir, 0o777)
  assert.throws(() => readEndings(dir), untrusted(/writable by group or others/))
  chmodSync(dir, 0o775)
  assert.throws(() => readEndings(dir), untrusted(/writable by group or others/))
  chmodSync(dir, 0o700)

  // Wrong owner on directory or file (simulated via uid override)
  assert.throws(() => readEndings(dir, { uid: process.getuid() + 1 }), untrusted(/owned by uid/))

  // Group/world-writable file
  chmodSync(file, 0o666)
  assert.throws(() => readEndings(dir), untrusted(/writable by group or others/))
  chmodSync(file, 0o664)
  assert.throws(() => readEndings(dir), untrusted(/writable by group or others/))

  // Unreadable regular file (openSync EACCES)
  chmodSync(file, 0o200)
  assert.throws(() => readEndings(dir), (e) => e.shape?.code === "turn-end-ledger-unreadable" && /EACCES/.test(e.message))
  chmodSync(file, 0o600)

  // Symlinked .jsonl file
  const symDir = scratch("endings-symfile-")
  const external = path.join(scratch("endings-ext-"), "ext.jsonl")
  writeFileSync(external, `${JSON.stringify(done("t/c", PR1))}\n`, { mode: 0o600 })
  symlinkSync(external, path.join(symDir, "s.jsonl"))
  assert.throws(() => readEndings(symDir), untrusted(/symbolic link/))

  // Named pipe (non-regular file)
  const fifoDir = scratch("endings-fifo-")
  execFileSync("mkfifo", [path.join(fifoDir, "s.jsonl")])
  assert.throws(() => readEndings(fifoDir), untrusted(/not a regular file/))
})

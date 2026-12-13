import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { execFileSync, spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { headlessCheck, record } from "../../../../../plugins/desk/hooks/lib/turn-end-gate.cjs"
import { findings } from "../../../../../plugins/desk/mcp/src/runtime/keepers.js"
import { endingsDir, progressOf, readEndings } from "../../../../../plugins/desk/mcp/src/runtime/outcomes.js"

const GATE = fileURLToPath(new URL("../../../../../plugins/desk/hooks/lib/turn-end-gate.cjs", import.meta.url))
const PR = "https://github.com/o/r/pull/9"
const run = (output, prExists, extra = {}) => {
  const home = mkdtempSync(path.join(tmpdir(), "gate-"))
  if (extra.gitUser) writeFileSync(path.join(home, ".gitconfig"), `[user]\n\tname = ${extra.gitUser}\n`)
  if (extra.roster) {
    const desk = path.join(home, "desk")
    mkdirSync(path.join(desk, "_meta"), { recursive: true })
    mkdirSync(path.join(desk, "desks"), { recursive: true })
    writeFileSync(path.join(desk, "_meta", "desks.md"), ["| alias | identity |", "| --- | --- |", ...extra.roster.map(([a, id]) => `| ${a} | ${id} |`)].join("\n") + "\n")
    extra.deskRoot = desk
  }
  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") }
  const r = headlessCheck({ session: "s1", output, repo: "o/r", head: "lane/x", card: "work/task", prExists, env, deskRoot: extra.deskRoot ?? null })
  const ledger = readFileSync(path.join(home, ".local/state/ouroboros-skills/desk/turn-ends/s1.jsonl"), "utf8").trim().split("\n").map(JSON.parse)
  return { ...r, ledger }
}

test("done passes only when GitHub shows a PR for the lane branch, and is recorded", () => {
  const ok = run("Ending: done; shipped: x", () => PR)
  assert.equal(ok.code, 0)
  assert.deepEqual(ok.ledger[0].ending, { kind: "done", shipped: PR })
  const no = run("Ending: done; shipped: " + PR, () => null)
  assert.equal(no.code, 10)
  assert.match(no.text, /no pull request for lane\/x/)
  assert.equal(no.ledger[0].ending.kind, "unverified")
})

test("a headless lane cannot end waiting, or blocked on a system or unverified name, or with no Ending line (#2062)", () => {
  const wait = run("Ending: waiting; on: CI; wake: abcd1234; expires: 2999-01-01T00:00:00Z; blocks: all", () => PR)
  assert.equal(wait.code, 10)
  assert.match(wait.text, /cannot register a wake/)
  // No authoritative person source: fails closed for both system actors and unverified names.
  for (const actor of ["CI", "GitHub Actions", "the CI pipeline", "release workflow", "Ari"]) {
    assert.equal(run(`Ending: blocked; on: ${actor}; resume: approve the deployment in console`, () => PR).code, 10, actor)
  }
  // Even with a real person source, system actors remain rejected.
  for (const actor of ["GitHub Actions", "the CI pipeline", "release workflow"]) {
    assert.equal(run(`Ending: blocked; on: ${actor}; resume: approve the deployment in console`, () => PR, { gitUser: "Ari Mendelow" }).code, 10, actor)
  }
  assert.equal(run("all done, trust me", () => PR).code, 10)
})

test("blocked on a verified person and no ready work are valid recorded endings (#2062)", () => {
  const viaGit = run("Ending: blocked; on: Ari; resume: grant the privacy permission then rerun", () => null, { gitUser: "Ari Mendelow" })
  assert.equal(viaGit.code, 0)
  assert.equal(viaGit.ledger[0].ending.person_source, "git_user")
  const viaRoster = run("Ending: blocked; on: @arimendelow; resume: grant the privacy permission then rerun", () => null, { roster: [["ari", "arimendelow"]] })
  assert.equal(viaRoster.code, 0)
  assert.equal(viaRoster.ledger[0].ending.person_source, "crew_roster")
  const idle = run("Ending: no ready work; checked: roadmap ready list and issue queue", () => null)
  assert.equal(idle.code, 0)
  assert.equal(idle.ledger[0].ending.kind, "no_ready_work")
})

test("the command exits 10 with resume text, and 2 on a bad call", () => {
  const home = mkdtempSync(path.join(tmpdir(), "gate-"))
  const file = path.join(home, "out.txt")
  writeFileSync(file, "Ending: no ready work; checked: nothing yet")
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: "" }
  const bad = spawnSync(process.execPath, [GATE, "check", "--session", "s2", "--evidence-file", file, "--pr-head", "lane/x", "--card", "work/task", "--since", "2026-11-29T12:00:00Z", "--repo", "o/r"], { env, encoding: "utf8" })
  assert.equal(bad.status, 0, bad.stderr)
  writeFileSync(file, "no ending")
  const r = spawnSync(process.execPath, [GATE, "check", "--session", "s2", "--evidence-file", file, "--pr-head", "lane/x", "--card", "work/task", "--since", "2026-11-29T12:00:00Z", "--repo", "o/r"], { env, encoding: "utf8" })
  assert.equal(r.status, 10)
  assert.match(r.stdout, /Ending: done/)
  assert.equal(spawnSync(process.execPath, [GATE, "check"], { env, encoding: "utf8" }).status, 2)
  assert.ok(readdirSync(path.join(home, ".local/state/ouroboros-skills/desk/turn-ends")).includes("s2.jsonl"))
})

test("the ledger records the task card, not the branch", () => {
  assert.equal(run("Ending: done; shipped: x", () => PR).ledger[0].card, "work/task")
})

test("the command ignores a closed unmerged PR, accepts an open one, and records the card", { skip: process.platform === "win32" }, () => {
  const home = mkdtempSync(path.join(tmpdir(), "gate-"))
  const bin = path.join(home, "bin")
  mkdirSync(bin)
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\ncat \"$GH_FIXTURE\"\n", { mode: 0o755 })
  const file = path.join(home, "out.txt")
  writeFileSync(file, "Ending: done; shipped: x")
  const fixture = path.join(home, "prs.json")
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: "", GH_FIXTURE: fixture, PATH: `${bin}${path.delimiter}${process.env.PATH}` }
  const go = prs => { writeFileSync(fixture, JSON.stringify(prs)); return spawnSync(process.execPath, [GATE, "check", "--session", "s3", "--evidence-file", file, "--pr-head", "lane/x", "--card", "work/task", "--since", "2026-11-29T12:00:00Z", "--repo", "o/r"], { env, encoding: "utf8" }) }
  const t = "2026-11-29T13:00:00Z"
  assert.equal(go([{ url: PR, state: "CLOSED", createdAt: t }]).status, 10)
  assert.equal(go([{ url: PR, state: "CLOSED", createdAt: t }, { url: PR + "0", state: "OPEN", createdAt: t }]).status, 0)
  assert.equal(go([{ url: PR, state: "MERGED", createdAt: "2026-11-26T09:00:00Z" }]).status, 10)
  assert.equal(go([{ url: PR, state: "MERGED", createdAt: "2026-11-29T12:00:00Z" }]).status, 0)
  const ledger = readFileSync(path.join(home, ".local/state/ouroboros-skills/desk/turn-ends/s3.jsonl"), "utf8").trim().split("\n").map(JSON.parse)
  assert.deepEqual(ledger.map(e => e.card), Array(4).fill("work/task"))
  assert.equal(spawnSync(process.execPath, [GATE, "check", "--session", "s3", "--evidence-file", file, "--pr-head", "lane/x", "--repo", "o/r"], { env, encoding: "utf8" }).status, 2)
})

test("an unwritable ledger is never a quiet exit 0: code 3 names the ledger folder, and a rejected ending stays 10", async () => {
  const home = await mkTempRoot("gate-")
  const notAFolder = path.join(home, "state")
  writeFileSync(notAFolder, "")
  const ledgerDir = path.join(notAFolder, "ouroboros-skills", "desk", "turn-ends")
  const env = { HOME: home, XDG_STATE_HOME: notAFolder }
  const call = (output, prExists) => headlessCheck({ session: "s1", output, repo: "o/r", head: "lane/x", card: "work/task", prExists, env })
  const verified = call("Ending: done; shipped: x", () => PR)
  assert.equal(verified.code, 3)
  assert.ok(verified.text.includes(ledgerDir), verified.text)
  assert.match(verified.text, /not recorded/)
  assert.match(verified.text, /Check that folder is writable/)
  const rejected = call("no ending", () => PR)
  assert.equal(rejected.code, 10)
  assert.ok(rejected.text.includes(ledgerDir), rejected.text)

  const file = path.join(home, "out.txt")
  writeFileSync(file, "Ending: no ready work; checked: nothing yet")
  const cli = spawnSync(process.execPath, [GATE, "check", "--session", "s1", "--evidence-file", file, "--pr-head", "lane/x", "--card", "work/task", "--since", "2026-11-29T12:00:00Z", "--repo", "o/r"], { env: { ...process.env, ...env }, encoding: "utf8" })
  assert.equal(cli.status, 3)
  assert.equal(cli.stdout, "")
  assert.ok(cli.stderr.includes(ledgerDir), cli.stderr)
})

// Issue #2067: writer rejects symlinked/junctioned directories, loose POSIX modes, wrong owners, FIFOs, read-only paths, and invalid session ids.
test("record and headlessCheck reject symlinked or junctioned ledger folders and invalid session ids across platforms", async () => {
  const root = await mkTempRoot("gate-link-")
  const target = path.join(root, "outside")
  mkdirSync(target, { recursive: true, mode: 0o700 })
  const state = path.join(root, "state")
  const parent = path.join(state, "ouroboros-skills", "desk")
  mkdirSync(parent, { recursive: true })
  symlinkSync(target, path.join(parent, "turn-ends"), process.platform === "win32" ? "junction" : "dir")
  const env = { HOME: root, XDG_STATE_HOME: state }
  const res = headlessCheck({ session: "s1", output: "Ending: no ready work; checked: roadmap ready list", repo: "o/r", head: "lane/x", card: "work/task", prExists: () => null, env })
  assert.equal(res.code, 3)
  assert.match(res.text, /symbolic link/)
  assert.deepEqual(readdirSync(target), [])

  for (const badSession of ["", "..", ".", "a/b", "s 1"]) {
    const bad = record({ HOME: root, XDG_STATE_HOME: path.join(root, "ok-state") }, { session: badSession, host: "headless", at: "2026-12-01T10:00:00.000Z", card: "work/task", ending: { kind: "no_ready_work", checked: "roadmap" } })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, "ledger_untrusted")
  }
})

test("record and headlessCheck reject group/world-writable modes, wrong owners, symlinked files, FIFOs, and non-writable paths on POSIX", { skip: process.platform === "win32" }, async () => {
  const root = await mkTempRoot("gate-posix-")
  const state = path.join(root, "state")
  const dir = endingsDir({ XDG_STATE_HOME: state })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const env = { HOME: root, XDG_STATE_HOME: state }
  const call = () => headlessCheck({ session: "s1", output: "Ending: no ready work; checked: roadmap ready list", repo: "o/r", head: "lane/x", card: "work/task", prExists: () => null, env })

  // Group/world-writable folder
  chmodSync(dir, 0o777)
  const looseDir = call()
  assert.equal(looseDir.code, 3)
  assert.match(looseDir.text, /writable by group or others/)
  assert.deepEqual(readdirSync(dir), [])

  // Read-only folder (W_OK check)
  chmodSync(dir, 0o500)
  const roDir = call()
  assert.equal(roDir.code, 3)
  assert.match(roDir.text, /not writable/)
  chmodSync(dir, 0o700)

  // Group/world-writable existing file
  const file = path.join(dir, "s1.jsonl")
  writeFileSync(file, "", { mode: 0o600 })
  chmodSync(file, 0o666)
  const looseFile = call()
  assert.equal(looseFile.code, 3)
  assert.match(looseFile.text, /writable by group or others/)
  assert.equal(readFileSync(file, "utf8"), "")

  // Read-only existing file (W_OK check)
  chmodSync(file, 0o400)
  const roFile = call()
  assert.equal(roFile.code, 3)
  assert.match(roFile.text, /not writable/)
  chmodSync(file, 0o600)

  // Wrong owner on dir or file
  const wrongOwner = record(env, { session: "s1", host: "headless", at: "2026-12-01T10:00:00.000Z", card: "work/task", ending: { kind: "no_ready_work", checked: "roadmap" } }, { uid: process.getuid() + 1 })
  assert.equal(wrongOwner.ok, false)
  assert.equal(wrongOwner.code, "ledger_untrusted")
  assert.match(wrongOwner.reason, /owned by uid/)

  // Symlinked file inside ledger
  unlinkSync(file)
  const outsideFile = path.join(root, "outside.jsonl")
  writeFileSync(outsideFile, "", { mode: 0o600 })
  symlinkSync(outsideFile, file)
  const symFile = call()
  assert.equal(symFile.code, 3)
  assert.match(symFile.text, /symbolic link/)
  assert.equal(readFileSync(outsideFile, "utf8"), "")

  // FIFO inside ledger fails immediately instead of hanging
  unlinkSync(file)
  execFileSync("mkfifo", [file])
  const fifoRes = call()
  assert.equal(fifoRes.code, 3)
  assert.match(fifoRes.text, /not a regular file/)
})

test("end-to-end producer and reader: valid recorded endings count while forged mismatched or malformed lines are ignored", async () => {
  const root = await mkTempRoot("gate-e2e-")
  const state = path.join(root, "state")
  const env = { HOME: root, XDG_STATE_HOME: state }
  const dir = endingsDir({ XDG_STATE_HOME: state })
  const shippedPr = "https://github.com/ourostack/desk/pull/99"
  const unverified = headlessCheck({ session: "s-real", output: "still working", repo: "ourostack/desk", head: "lane/x", card: "work/task", prExists: () => null, env, now: () => Date.parse("2026-12-01T10:00:00.000Z") })
  assert.equal(unverified.code, 10)

  // Drop forged entries with mismatched session or missing host/schema into the ledger folder.
  writeFileSync(path.join(dir, "forged.jsonl"), [
    JSON.stringify({ session: "s-real", host: "headless", at: "2026-12-01T11:00:00.000Z", card: "work/task", ending: { kind: "done", shipped: shippedPr } }),
    JSON.stringify({ at: "2026-12-01T11:05:00.000Z", card: "work/task", ending: { kind: "no_ready_work", checked: "fake" } }),
  ].join("\n") + "\n", { mode: 0o600 })

  const before = readEndings(dir)
  assert.equal(before.length, 1)
  assert.equal(before[0].ending.kind, "unverified")
  assert.equal(progressOf({ card: "work/task", endings: before, lookup: () => ({ merged: true, mergedAt: "2026-12-01T10:30:00Z" }) }).count, 0)
  assert.deepEqual(findings({ endings: before, leases: [], now: Date.parse("2026-12-01T12:00:00.000Z") }).map(f => f.kind), ["unverified_end"])

  // Now the real producer records a valid done ending; reader admits it and progress counts it once verified.
  const ok = headlessCheck({ session: "s-real", output: `Ending: done; shipped: ${shippedPr}`, repo: "ourostack/desk", head: "lane/x", card: "work/task", prExists: () => shippedPr, env, now: () => Date.parse("2026-12-01T11:30:00.000Z") })
  assert.equal(ok.code, 0)
  const after = readEndings(dir)
  assert.equal(after.length, 2)
  assert.equal(progressOf({ card: "work/task", endings: after, lookup: () => ({ merged: true, mergedAt: "2026-12-01T11:31:00Z" }) }).count, 1)
  assert.deepEqual(findings({ endings: after, leases: [], now: Date.parse("2026-12-01T12:00:00.000Z") }), [])
})

test("the CLI check verifies blocked endings against --desk crew roster and rejects system actors (#2062)", async () => {
  const home = await mkTempRoot("gate-cli-people-")
  const desk = path.join(home, "crew-desk")
  mkdirSync(path.join(desk, "_meta"), { recursive: true })
  mkdirSync(path.join(desk, "desks"), { recursive: true })
  writeFileSync(path.join(desk, "_meta", "desks.md"), "| alias | identity |\n| --- | --- |\n| ari | arimendelow |\n")
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_STATE_HOME: path.join(home, "state"), XDG_CONFIG_HOME: path.join(home, ".config"), GH_CONFIG_DIR: path.join(home, ".config", "gh"), GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") }
  delete env.APPDATA
  delete env.DESK_REGISTRY
  const file = path.join(home, "out.txt")
  writeFileSync(file, "Ending: blocked; on: GitHub Actions; resume: approve the release deployment")
  const bad = spawnSync(process.execPath, [GATE, "check", "--session", "s4", "--evidence-file", file, "--pr-head", "lane/x", "--card", "work/task", "--since", "2026-11-29T12:00:00Z", "--repo", "o/r", "--desk", desk], { cwd: home, env, encoding: "utf8" })
  assert.equal(bad.status, 10)
  writeFileSync(file, "Ending: blocked; on: Ari; resume: approve the release deployment")
  const ok = spawnSync(process.execPath, [GATE, "check", "--session", "s4", "--evidence-file", file, "--pr-head", "lane/x", "--card", "work/task", "--since", "2026-11-29T12:00:00Z", "--repo", "o/r", "--desk", desk], { cwd: home, env, encoding: "utf8" })
  assert.equal(ok.status, 0, ok.stderr || ok.stdout)
})

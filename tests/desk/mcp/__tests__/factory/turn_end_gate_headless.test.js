import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { headlessCheck } from "../../../../../plugins/desk/hooks/lib/turn-end-gate.cjs"

const GATE = fileURLToPath(new URL("../../../../../plugins/desk/hooks/lib/turn-end-gate.cjs", import.meta.url))
const PR = "https://github.com/o/r/pull/9"
const run = (output, prExists) => {
  const home = mkdtempSync(path.join(tmpdir(), "gate-"))
  const r = headlessCheck({ session: "s1", output, repo: "o/r", head: "lane/x", card: "work/task", prExists, env: { HOME: home } })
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

test("a headless lane cannot end waiting, or blocked on itself, or with no Ending line", () => {
  const wait = run("Ending: waiting; on: CI; wake: abcd1234; expires: 2999-01-01T00:00:00Z; blocks: all", () => PR)
  assert.equal(wait.code, 10)
  assert.match(wait.text, /cannot register a wake/)
  assert.equal(run("Ending: blocked; on: CI; resume: rerun the whole thing", () => PR).code, 10)
  assert.equal(run("all done, trust me", () => PR).code, 10)
})

test("blocked on a person and no ready work are valid recorded endings", () => {
  assert.equal(run("Ending: blocked; on: Ari; resume: grant the privacy permission then rerun", () => null).code, 0)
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

test("an unwritable ledger is never a quiet exit 0: code 3 names the ledger folder, and a rejected ending stays 10", () => {
  const home = mkdtempSync(path.join(tmpdir(), "gate-"))
  try {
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
  } finally { rmSync(home, { recursive: true, force: true }) }
})

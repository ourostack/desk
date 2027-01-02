import { strict as assert } from "node:assert"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import { readOwnProcessStart } from "../../../../../plugins/desk/mcp/src/readiness/process-start.js"
import { cardName, workHome } from "../../../../../plugins/desk/mcp/src/runtime/work-ready.js"
import { issue, localGarden, read, until, world } from "./_work_helpers.js"

const id = "robin/garden#7"

function interrupted(mode) {
  const { dir, desk, host } = world()
  const file = (name) => path.join(dir, name)
  // Shorten only the five-minute command limit. The stand-in really hangs until stopped.
  writeFileSync(file("limit.cjs"), `
    const cp = require("node:child_process"), sync = cp.spawnSync, later = setTimeout
    const limit = ms => ms === 300000 ? 3000 : ms
    cp.spawnSync = (cmd, args, opts) => sync(cmd, args, { ...opts, timeout: limit(opts?.timeout) })
    require("node:module").syncBuiltinESMExports()
    global.setTimeout = (fn, ms, ...args) => later(fn, limit(ms), ...args)
  `)
  writeFileSync(file("claim.cjs"), `
    const fs = require("node:fs")
    process.chdir(__dirname)
    const [action, issue, worker] = process.argv.slice(2)
    const read = name => fs.existsSync(name) && fs.readFileSync(name, "utf8")
    const owner = read("owner")
    fs.appendFileSync("calls", action + " " + issue + " " + worker + "\\n")
    if (action === "claim") {
      if (${JSON.stringify(mode)} !== "before") fs.writeFileSync("owner", worker)
      setTimeout(() => process.exit(2), 30000)
    } else if (action === "status") {
      if (read("offline")) process.exit(1)
      console.log(owner ? "claimed " + owner + " since 2027-01-01T00:00:00Z" : "free no-release")
    } else {
      if (read("busy") || worker !== owner) process.exit(1)
      fs.unlinkSync("owner")
    }
  `)
  const command = (what) => [process.execPath, file("claim.cjs"), what, "{issue}", "{worker}"]
  const machine = host("oak", { desks: [], claim: command("claim"), holder: command("status"), release: command("release"), room: [process.execPath, "-e", "process.exit(1)"] })
  localGarden(machine, desk)
  machine.env.NODE_OPTIONS = `${machine.env.NODE_OPTIONS ?? ""} --require "${file("limit.cjs")}"`
  const run = () => machine.work("run", id, "--", process.execPath, "-e", "console.log('agent ran')")
  return { machine, at: file, run, calls: () => read(file("calls")) }
}

test("a claim cut off before or after writing never starts an agent and gives back only its own claim", () => {
  for (const mode of ["before", "after"]) {
    const { run, calls, at } = interrupted(mode)
    const result = run()
    assert.equal(result.status, 1, result.stderr)
    assert.doesNotMatch(result.stdout, /agent ran/u)
    const worker = calls().split("\n")[0].split(" ")[2]
    assert.match(result.stderr, /timed out/u)
    assert.ok(result.stderr.includes(id) && result.stderr.includes(worker), result.stderr)
    assert.equal(existsSync(at("owner")), false)
    assert.deepEqual(calls().trim().split("\n"), (mode === "before" ? ["claim", "status"] : ["claim", "status", "release"]).map(action => `${action} ${id} ${worker}`))
  }
})

test("serve retries an unreadable or unreleased start even with no room, but leaves a successor's claim alone", async (t) => {
  for (const failure of ["offline", "busy", "replaced"]) {
    const { machine, at, run, calls } = interrupted("after")
    const flag = at(failure === "offline" ? "offline" : "busy")
    writeFileSync(flag, "yes")
    const result = run()
    const worker = read(at("owner"))
    assert.ok(worker && result.stderr.includes(worker) && result.stderr.includes(id), result.stderr)
    assert.match(result.stderr, failure === "offline" ? /couldn't check/u : /couldn't release/u)
    assert.equal(calls().includes("release"), failure !== "offline")
    rmSync(flag)
    if (failure === "replaced") writeFileSync(at("owner"), "elm")
    const before = calls()
    const serve = machine.start("serve")
    t.after(async () => { serve.child.kill("SIGTERM"); await serve.ended })
    await until(() => serve.text.includes(worker), { say: () => serve.text })
    assert.ok(serve.text.includes(id), serve.text)
    const actions = failure === "replaced" ? ["status"] : ["status", "release"]
    assert.deepEqual(calls().slice(before.length).trim().split("\n"), actions.map(action => `${action} ${id} ${worker}`))
    assert.equal(read(at("owner")), failure === "replaced" ? "elm" : "")
  }
})

test("an interrupted claim takeover checks the published claim before the standard release", { skip: process.platform === "win32" }, () => {
  const { dir, bin, host, publish, refs } = world()
  publish({ shed: "A shed" })
  const previous = `elm-${cardName(id)}-0a1b`
  const record = path.join(dir, "owner")
  writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env node
    const fs = require("node:fs"), file = ${JSON.stringify(record)}
    const [, action, issue, , worker, from, holder] = process.argv.slice(2)
    if (action === "graphql") {
      const message = "<!-- ouro-claim: " + fs.readFileSync(file, "utf8") + " -->"
      console.log(JSON.stringify({ data: { a0: { object: { message, committedDate: new Date().toISOString() } } } }))
      process.exit(0)
    }
    if (issue !== ${JSON.stringify(id)}) process.exit(2)
    if (action === "claim") {
      if (!from) { console.error("held by ${previous}"); process.exit(1) }
      if (holder !== "${previous}") process.exit(2)
      fs.writeFileSync(file, worker)
      process.kill(process.pid, "SIGTERM")
    } else if (action === "release" && fs.readFileSync(file, "utf8") === worker) fs.writeFileSync(file, "released")
  `)
  const claim = ["gh", "ouro-pr", "claim", "{issue}", "--as", "{worker}"]
  const machine = host("oak", { claim, takeOver: [...claim, "--from", "{holder}"] })
  const result = machine.work("run", id)
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /stopped by SIGTERM.*released oak-card-/u)
  assert.equal(read(record), "released")
  assert.equal(refs(), "")
})

test("an interrupted claim respects a published wait even when the holder command confirms the worker", { skip: process.platform === "win32" }, () => {
  const { dir, host, github, desk } = world()
  const claim = [process.execPath, "-e", `
    const fs = require("node:fs"), [file, worker, wait] = process.argv.slice(1)
    const data = JSON.parse(fs.readFileSync(file))
    data.claims = { "${id}": { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: " + worker + " -->" + wait } }
    fs.writeFileSync(file, JSON.stringify(data))
    process.kill(process.pid, "SIGTERM")
  `, path.join(dir, "github.json"), "{worker}"]
  const holder = [process.execPath, "-e", "console.log('claimed {worker} since 2027-01-01T00:00:00Z')"]
  for (const wait of ["", "\nWaiting for a release\nLook again by: 2099-01-01T00:00Z"]) {
    github({ refs: { [id]: issue(id) } })
    const machine = host(wait ? "oak" : "ash", { desks: [], holder, claims: "refs/ouro-claims/", claim: [...claim, wait], release: ["echo", "gave back {worker}"] })
    localGarden(machine, desk)
    const result = machine.work("run", id)
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stderr.includes("gave back"), !wait, result.stderr)
  }
})

test("serve retries a late claim after PID reuse without touching a live start", async (t) => {
  const { machine, run, calls, at } = interrupted("before")
  const result = run()
  const worker = calls().split("\n")[0].split(" ")[2]
  assert.ok(result.stderr.includes("no claim to release"), result.stderr)
  const file = path.join(workHome(machine.env), "claiming.json")
  const pending = JSON.parse(read(file))
  const live = "oak-alone-0123456789ab-0123"
  pending[live] = { id: "robin/garden#8", pid: process.pid, start: await readOwnProcessStart() }
  pending[worker] = { ...pending[worker], pid: process.pid, start: "previous process" }
  writeFileSync(file, JSON.stringify(pending))
  writeFileSync(at("owner"), worker)
  const serve = machine.start("serve")
  t.after(async () => { serve.child.kill("SIGTERM"); await serve.ended })
  await until(() => serve.text.includes(`released ${worker}`), { say: () => serve.text })
  assert.equal(read(at("owner")), "")
  assert.deepEqual(JSON.parse(read(file)), { [live]: pending[live] })
  assert.ok(!calls().includes(live))
})

test("an unreadable interrupted claim record is reported rather than treated as an empty list", async (t) => {
  const machine = world().host("oak", { desks: [], claim: ["false"] })
  const home = workHome(machine.env)
  mkdirSync(home, { recursive: true })
  writeFileSync(path.join(home, "claiming.json"), "{")
  const serve = machine.start("serve")
  t.after(async () => { serve.child.kill("SIGTERM"); await serve.ended })
  await until(() => serve.text.includes("couldn't check interrupted claims"), { say: () => serve.text })
  assert.match(serve.text, /couldn't read .*claiming.json/u)
  assert.match(machine.work("run", id).stderr, /couldn't read .*claiming.json/u)
  assert.equal(read(path.join(home, "claiming.json")), "{")
})

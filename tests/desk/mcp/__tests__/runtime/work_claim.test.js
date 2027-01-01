import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as http from "node:http"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { issue, read, until, world } from "./_work_helpers.js"

const posix = process.platform !== "win32"

/** Pauses processes, or lets them go on. Windows has no signal for that, but its own debuggers do it with these two calls. */
function freeze(runs, on) {
  const pids = runs.map(({ run }) => run.child.pid)
  if (posix) return pids.forEach((pid) => process.kill(pid, on ? "SIGSTOP" : "SIGCONT"))
  const call = on ? "NtSuspendProcess" : "NtResumeProcess"
  const script = `$t = Add-Type -PassThru -Name P${process.pid} -Namespace W -MemberDefinition '[DllImport("ntdll.dll")] public static extern int ${call}(IntPtr h);'; foreach ($p in ${pids.join(",")}) { $r = $t::${call}((Get-Process -Id $p).Handle); if ($r -ne 0) { throw $r } }`
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["ignore", "ignore", "inherit"] })
}

/** A machine without desks. `state` is who has each issue's claim, in a file that a stand-in for `gh ouro-pr` reads. */
function box(extra) {
  const it = world()
  const at = (name) => path.join(it.dir, name)
  const claim = (id, state) => writeFileSync(at(`claim-${id}.json`), JSON.stringify({ ...JSON.parse(read(at(`claim-${id}.json`))), ...state }))
  writeFileSync(at("tool.mjs"), `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
const [what, issue, worker, holder] = process.argv.slice(2), id = issue.split("#")[1], file = ${JSON.stringify(at("claim-"))} + id + ".json"
const has = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).who : undefined
if (what === "claim" && has && has !== holder) { console.error("held by " + has); process.exit(1) }
if (what === "claim") writeFileSync(file, JSON.stringify({ says: "claimed", who: worker }))
else {
  appendFileSync(file + ".asked", "x")
  const { says, who } = JSON.parse(readFileSync(file, "utf8"))
  if (says === "hangs") await new Promise((resolve) => setTimeout(resolve, 120_000))
  if (says === "down") { console.error("no network"); process.exit(1) }
  const since = " since 2027-01-01T00:00:00Z"
  console.log({ claimed: "claimed " + who + since, lapsed: "lapsed " + who + since, free: "free no-release", closed: "closed robin/garden#" + id, merged: "ouro-pr: https://github.com/robin/garden/pull/" + id + " has merged." }[says])
}
`)
  // Writes again and again, so its file's time is when it ended or was paused.
  writeFileSync(at("agent.mjs"), `
import { spawn } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
const file = ${JSON.stringify(at("beat-"))} + process.argv[2].split("#")[1]
setInterval(() => {
  if (!existsSync(file + ".end")) return writeFileSync(file, "x")
  if (readFileSync(file + ".end", "utf8")) spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], { detached: true, stdio: "inherit", windowsHide: true })
  process.exit(0)
}, 50)
`)
  const tool = (what) => [process.execPath, at("tool.mjs"), what, "{issue}", "{worker}"]
  const agent = (id) => [process.execPath, at("agent.mjs"), id]
  const host = it.host("oak", { desks: [], claim: tool("claim"), takeOver: [...tool("claim"), "{holder}"], holder: tool("status"), agent: agent("{id}"), ...extra })
  it.github({ refs: Object.fromEntries([7, 8, 9].map((number) => [`robin/garden#${number}`, issue(`robin/garden#${number}`)])) })
  Object.assign(host.env, { TEMP: host.home, TMP: host.home, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${it.desk.replaceAll("\\", "/")}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/robin/garden.git" })
  // The stand-in for gh needs a shebang, and an agent's own command is started without asking GitHub.
  const open = (id, ...command) => host.start("run", `robin/garden#${id}`, ...(command.length > 0 ? ["--", ...command] : posix ? [] : ["--", ...agent(`robin/garden#${id}`)]))
  const start = async (id) => {
    const run = open(id)
    const file = at(`beat-${id}`)
    const last = () => existsSync(file) && statSync(file).mtimeMs
    await until(last, { say: () => run.text })
    const asked = () => read(at(`claim-${id}.json.asked`)).length
    return { run, again: () => open(id), last, asked, beats: file, works: async () => { const from = last(); await sleep(500); return last() > from }, claim: (state) => claim(id, state), ended: async () => { await until(() => run.child.exitCode !== null, { ms: 90_000, say: () => run.text }); return run.ended }, end: () => writeFileSync(`${file}.end`, "") }
  }
  return { start, run: open, file: (id) => at(`claim-${id}.json`) }
}

test("on every system, a machine without desks that was asleep asks first who has the issue: a replaced agent ends within seconds, and one whose claim only lapsed goes on", async (t) => {
  // None of these asks on time, and the longest silence an agent may keep ends during the sleep.
  const { start } = box({ staleSeconds: 3600, silentSeconds: 25 })
  const [taken, gone, lapsed, early] = await Promise.all([start(7), start(8), start(9), box({ staleSeconds: 2 }).start(7)])
  // This one asked before the sleep and has no answer yet.
  early.claim({ says: "hangs" })
  const from = early.asked()
  await until(() => early.asked() > from)
  freeze([taken, gone, lapsed, early], true)
  for (const one of [taken, early]) one.claim({ says: "claimed", who: "elm-garden-7-0000" })
  gone.claim({ says: "closed" })
  lapsed.claim({ says: "down" })
  await sleep(32_000)
  assert.deepEqual([taken, gone, lapsed].map(({ asked }) => asked()), [0, 0, 0])
  const woke = Date.now()
  freeze([taken, gone, lapsed, early], false)
  for (const one of [taken, gone, early]) assert.equal(await one.ended(), 1, one.run.text)
  t.diagnostic(`after the machine woke up, its replaced agent acted for ${taken.last() - woke} ms and ended within ${Date.now() - woke} ms`)
  assert.match(taken.run.text, /another worker has it now \(elm-garden-7-0000\)/u)
  assert.match(gone.run.text, /nobody has its claim any more/u)
  for (const one of [taken, gone, early]) assert.ok(one.last() - woke < 10_000, one.run.text)
  assert.equal(await taken.works(), false)

  await until(() => lapsed.asked() >= 2, { say: () => lapsed.run.text })
  assert.equal(await lapsed.works(), !posix, "still where it can be, until somebody knows whose the work is")
  lapsed.claim({ says: "lapsed" })
  await until(lapsed.works, { say: () => lapsed.run.text })
  lapsed.end()
  assert.equal(await lapsed.ended(), 0, lapsed.run.text)
})

test("on every system, a machine without desks that was awake asks every staleSeconds: a worker whose own pull request landed goes on, and a replaced one ends", async () => {
  const { start } = box({ staleSeconds: 1 })
  const one = await start(7)
  for (const says of ["claimed", "down", "other", "lapsed", "closed", "merged"]) {
    one.claim({ says })
    const from = one.asked()
    await until(() => one.asked() >= from + 2, { say: () => one.run.text })
    assert.equal(await one.works(), true, says)
  }
  one.claim({ says: "free" })
  assert.equal(await one.ended(), 1)
  assert.match(one.run.text, /nobody has its claim any more/u)
})

test("on every system, an agent that can't be paused after a sleep is ended once GitHub could be reached for unsureSeconds and still nobody could tell whose work it is", async (t) => {
  // Each stands in for api.github.com: any answer counts, and a broken connection is none.
  const github = async (reached) => {
    const server = http.createServer((request, response) => (reached() ? response.writeHead(429).end() : request.socket.destroy())).listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(() => server.close())
    return `http://127.0.0.1:${server.address().port}/`
  }
  let woke = Infinity
  const unsureSeconds = 20
  const [offline, refused, dropping] = await Promise.all([() => false, () => true, () => Math.floor((Date.now() - woke) / 10_000) % 2 === 0].map(async (reached) => box({ staleSeconds: 3600, unsureSeconds, reach: await github(reached) }).start(7)))
  const all = [offline, refused, dropping]
  freeze(all, true)
  for (const one of all) one.claim({ says: "down" })
  await sleep(32_000)
  woke = Date.now()
  freeze(all, false)
  const after = async (one) => { assert.equal(await one.ended(), 1, one.run.text); return Date.now() - woke }
  if (posix) await sleep(45_000)
  else {
    const took = await Promise.all([refused, dropping].map(after))
    t.diagnostic(`unsureSeconds is ${unsureSeconds}: ended after ${took[0]} ms with GitHub reachable, and after ${took[1]} ms with a connection that dropped every 10 s`)
    assert.ok(took[0] >= 20_000 && took[0] < 29_000, String(took[0]))
    assert.ok(took[1] >= 30_000 && took[1] < 59_000, String(took[1]))
    for (const one of [refused, dropping]) assert.match(one.run.text, /nobody could tell who has its claim/u)
    const next = refused.again()
    await until(refused.works, { say: () => next.text })
    await sleep(Math.max(0, woke + 45_000 - Date.now()))
  }
  for (const one of posix ? all : [offline]) {
    assert.equal(one.run.child.exitCode, null, one.run.text)
    one.claim({ says: "claimed" })
    await until(one.works, { say: () => one.run.text })
  }
})

test("on every system, a machine without desks goes on with its own work once it saw the earlier agent end, and not before", async () => {
  const { start, run, file } = box({ staleSeconds: 3600 })
  const who = () => JSON.parse(read(file(7))).who
  const one = await start(7)
  const refused = async () => {
    const before = who()
    const next = run(7)
    assert.equal(await next.ended, 1)
    assert.match(next.text, new RegExp(`couldn't be claimed: held by ${before}`, "u"))
  }
  const goesOn = async () => {
    const before = who()
    const next = run(7)
    await until(() => who() !== before, { say: () => next.text })
    await until(one.works, { say: () => next.text })
    return next
  }
  const end = async (worker, how) => {
    writeFileSync(`${one.beats}.end`, how)
    assert.equal(await worker.ended, 0, worker.text)
    rmSync(`${one.beats}.end`)
  }
  await refused()
  await end(one.run, "")
  const before = who()
  const unstarted = run(7, path.join(path.dirname(file(7)), "no-such-program"))
  assert.equal(await unstarted.ended, 1)
  assert.notEqual(who(), before, "it has the claim, and nobody works under it")
  const second = await goesOn()
  // What it started still has its output, and may still be at work.
  await end(second, "leaves something")
  await refused()

  // Nobody saw the agent of a killed run end.
  one.claim({ who: undefined })
  const third = await goesOn()
  process.kill(third.child.pid, "SIGKILL")
  await third.ended
  await refused()

  one.claim({ who: "elm-alone-0123456789ab-0000" })
  await refused()
})

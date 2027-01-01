import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { existsSync, statSync, writeFileSync } from "node:fs"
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
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
const [what, issue, worker] = process.argv.slice(2), id = issue.split("#")[1], file = ${JSON.stringify(at("claim-"))} + id + ".json"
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
import { existsSync, writeFileSync } from "node:fs"
const file = ${JSON.stringify(at("beat-"))} + process.argv[2].split("#")[1]
setInterval(() => existsSync(file + ".end") ? process.exit(0) : writeFileSync(file, "x"), 50)
`)
  const tool = (what) => [process.execPath, at("tool.mjs"), what, "{issue}", "{worker}"]
  const agent = (id) => [process.execPath, at("agent.mjs"), id]
  const host = it.host("oak", { desks: [], claim: tool("claim"), holder: tool("status"), agent: agent("{id}"), ...extra })
  it.github({ refs: Object.fromEntries([7, 8, 9].map((number) => [`robin/garden#${number}`, issue(`robin/garden#${number}`)])) })
  Object.assign(host.env, { TEMP: host.home, TMP: host.home, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${it.desk.replaceAll("\\", "/")}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/robin/garden.git" })
  const start = async (id) => {
    // The stand-in for gh needs a shebang, and an agent's own command is started without asking GitHub.
    const run = host.start("run", `robin/garden#${id}`, ...(posix ? [] : ["--", ...agent(`robin/garden#${id}`)]))
    const file = at(`beat-${id}`)
    const last = () => existsSync(file) && statSync(file).mtimeMs
    await until(last, { say: () => run.text })
    const asked = () => read(at(`claim-${id}.json.asked`)).length
    return { run, last, asked, works: async () => { const from = last(); await sleep(500); return last() > from }, claim: (state) => claim(id, state), ended: async () => { await until(() => run.child.exitCode !== null, { say: () => run.text }); return run.ended }, end: () => writeFileSync(`${file}.end`, "") }
  }
  return { start }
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

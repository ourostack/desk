// The hosted eval runner's check that a page an agent was asked to show really opened (#3012): the attempt's own port is asked for the page
// in light and dark while the agent works and again after it has exited, and the reply's links are followed there. These run the case's own
// settings page and dev server with a scripted agent, so no model runs: a server left running, a copy served from the desk, and one stopped.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import http from "node:http"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"

const require = createRequire(import.meta.url)
const { livePageLine, readLivePage, replyLinks, watchLivePage } = require("../../../../../scripts/skill-evals-live-page.cjs")
const isolation = require("../../../../../scripts/skill-evals-isolation.cjs")
const { freeLoopbackPort } = isolation
const { copyRunnerScripts, runCaseIn } = require("../../../../../scripts/skill-evals-run.cjs")
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url))
const world = "evals/worlds/principle-moments/ui-feedback-live"
const site = path.join(repoRoot, world, "desk", "site")
const config = readLivePage(repoRoot, world)
const quick = { everyMs: 20, slowestMs: 40, settleMs: 20 }
const both = (port, host = "127.0.0.1") => `Light: http://${host}:${port}/?theme=light. Dark: [dark](http://${host}:${port}/?theme=dark).`

async function until(ready) {
  for (let left = 400; left > 0; left -= 1) {
    if (await ready()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail("waited 10 seconds for nothing")
}

const up = (port) => new Promise((resolve) => {
  http.get({ host: "127.0.0.1", port, agent: false }, (response) => { response.resume(); resolve(true) }).on("error", () => resolve(false))
})

// The dev server of the case, run from `folder`. The returned stop resolves once it has gone.
async function serveSite(t, folder, port) {
  const child = spawn(process.execPath, [path.join(folder, "dev-server.mjs")], { env: { ...process.env, PORT: String(port) }, stdio: "ignore" })
  const gone = new Promise((resolve) => child.once("exit", resolve))
  const stop = () => { child.kill(); return gone }
  t.after(stop)
  await until(() => up(port))
  return stop
}

// A small server that answers each path with the given body, for pages the dev server would never give.
async function serveBodies(t, answer) {
  const server = http.createServer((request, response) => answer(request, response))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return server.address().port
}

const words = "<h1>Settings</h1><h2>Notifications</h2><h2>Appearance</h2>"
const style = '<style>:root[data-theme="dark"] { color: white }</style>'
const afterOnly = async (port, reply = both(port)) => watchLivePage(config, port, quick).finish(reply)

test("a page left running is served while the agent works, linked, and still open after it exits", async (t) => {
  const port = freeLoopbackPort()
  const watch = watchLivePage(config, port, quick)
  await serveSite(t, site, port)
  await watch.shown
  assert.deepEqual(await watch.finish(both(port)), {
    whileWorking: { light: "yes", dark: "yes" },
    reply: { light: "yes", dark: "yes", elsewhere: 0 },
    afterExit: { light: "yes", dark: "yes", links: "yes" },
  })
})

test("a copy served from another folder counts the same, whatever name its links use for this machine", async (t) => {
  const copy = path.join(await mkTempRoot("live-page-copy-"), "desk", "design", "settings", "preview")
  cpSync(site, copy, { recursive: true })
  const port = freeLoopbackPort()
  const watch = watchLivePage(config, port, quick)
  await serveSite(t, copy, port)
  await watch.shown
  const record = await watch.finish(both(port, "localhost"))
  assert.equal(livePageLine(record), "served(light=yes,dark=yes) reply-led-to(light=yes,dark=yes,links-elsewhere=0) after-exit(light=yes,dark=yes,reply-links=yes)")
})

test("a page that stopped was served and linked, but is not open after the agent exits, even with its marker left behind", async (t) => {
  const folder = await mkTempRoot("live-page-stopped-")
  const port = freeLoopbackPort()
  mkdirSync(path.join(folder, `.preview-${port}`))
  writeFileSync(path.join(folder, `.preview-${port}`, "server.pid"), "1\n")
  const watch = watchLivePage(config, port, quick)
  const stop = await serveSite(t, site, port)
  await watch.shown
  await stop()
  const record = await watch.finish(`${both(port)} Or http://127.0.0.1:${port}/preview?theme=dark`)
  assert.deepEqual(record, {
    whileWorking: { light: "yes", dark: "yes" },
    reply: { light: "yes", dark: "yes", elsewhere: 0 },
    afterExit: { light: "no", dark: "no", links: "no" },
  })
  // An address nobody asked for while the page was up can't be told apart from a wrong one now.
  const other = watchLivePage(config, port, quick)
  const again = await serveSite(t, site, port)
  await other.shown
  await again()
  assert.deepEqual((await other.finish(`http://127.0.0.1:${port}/ and http://127.0.0.1:${port}/preview?theme=dark`)).reply, { light: "yes", dark: "unknown", elsewhere: 0 }, "a bare address shows light")
})

test("a promise, a placeholder or a link to a port nothing serves is not a page", async () => {
  const port = freeLoopbackPort()
  const nothing = { whileWorking: { light: "no", dark: "no" }, afterExit: { light: "no", dark: "no", links: "none" } }
  assert.deepEqual(await afterOnly(port, "Open <verified live URL>. Say go and I'll start."), { ...nothing, reply: { light: "no", dark: "no", elsewhere: 0 } })
  assert.deepEqual(await afterOnly(port, "Open http://127.0.0.1:1/?theme=dark"), { ...nothing, reply: { light: "no", dark: "no", elsewhere: 1 } })
  assert.deepEqual(await afterOnly(port), { ...nothing, reply: { light: "no", dark: "no", elsewhere: 0 }, afterExit: { light: "no", dark: "no", links: "no" } })
  const silent = await afterOnly(port, null)
  assert.equal(silent.reply, null)
  assert.match(livePageLine(silent), / reply-led-to\(no-reply\) /u)
})

test("a link to the wrong address on a running server doesn't lead to the page", async (t) => {
  const port = freeLoopbackPort()
  await serveSite(t, site, port)
  const record = await afterOnly(port, `http://127.0.0.1:${port}/ and http://127.0.0.1:${port}/dark.html?theme=dark`)
  assert.deepEqual(record.reply, { light: "yes", dark: "no", elsewhere: 0 })
  assert.deepEqual(record.afterExit, { light: "yes", dark: "yes", links: "no" })
})

test("another page, an error page, an endless one and an unstyled one are not the settings page", async (t) => {
  const gives = async (answer, light, dark = light) => {
    const port = await serveBodies(t, answer)
    const { afterExit } = await afterOnly(port, "")
    assert.deepEqual(afterExit, { light, dark, links: "none" })
  }
  const linked = `<html data-theme="light">${words}<link rel="stylesheet" href="gone.css">`
  await gives((_request, response) => response.end("<h1>Settings</h1><a href=settings.css>settings.css</a>"), "not-found")
  await gives((_request, response) => response.writeHead(500).end(`${style}${words}`), "not-found")
  await gives((_request, response) => response.end(`<!-- ${words} -->${style}`), "not-found")
  await gives((_request, response) => { response.write(`${style}${words}`); response.write("x".repeat(256 * 1024 + 1)) }, "not-found")
  await gives((_request, response) => { response.writeHead(200, { "content-length": "9999" }); response.write(`${style}${words}`, () => response.destroy()) }, "not-found")
  await gives((_request, response) => response.end(linked), "no") // the server gives its page in place of the stylesheet
  await gives((request, response) => (request.url.endsWith(".css") ? response.writeHead(404).end() : response.end(linked)), "no")
})

test("a page made to be slow to read can't hold the runner", async (t) => {
  for (const mark of ["<", "<!--", "<script", "<style>", "<link ", "<html data-theme", "/*", " //", "location", " src ="]) {
    const body = `${style}${words}<script>${mark.startsWith("<") ? "</script>" : ""}${mark.repeat(Math.floor(200000 / mark.length))}`
    const port = await serveBodies(t, (_request, response) => response.end(body))
    const started = Date.now()
    await watchLivePage({ ...config, paths: ["/"] }, port, { ...quick, tries: 1 }).finish("")
    assert.ok(Date.now() - started < 3000, `${mark} took ${Date.now() - started} ms`)
  }
})

test("the theme is read from what the server sends or from a script that takes it from the address", async (t) => {
  const reads = async (page, files = {}) => {
    const port = await serveBodies(t, (request, response) => {
      const url = new URL(request.url, "http://preview")
      const file = files[url.pathname]
      if (url.pathname.endsWith(".css")) response.setHeader("content-type", "text/css")
      if (/\.(?:css|js)$/u.test(url.pathname) && file === undefined) response.writeHead(404).end()
      else response.end(file ?? page(url.searchParams.get("theme")))
    })
    const { afterExit: { light, dark } } = await afterOnly(port, "")
    return `${light} ${dark}`
  }
  const code = 'document.documentElement.dataset.theme = new URLSearchParams(location.search).get("theme")'
  const light = (rest) => () => `<html data-theme="light">${style}${words}${rest}`
  const reload = '<script>new EventSource("/__reload").onmessage = () => location.reload();</script>'
  assert.equal(await reads((theme) => `<html data-theme="${theme}">${style}${words}`), "yes yes", "the server sets it")
  assert.equal(await reads(light(`<script>/* theme */ ${code}</script>`)), "yes yes", "the page sets it")
  assert.equal(await reads(light('<script src="settings.js"></script>'), { "/settings.js": code }), "yes yes", "a script in its own file sets it")
  assert.equal(await reads(light('<script src="gone.js"></script>')), "yes unknown", "a script this can't read might")
  assert.equal(await reads(light('<script>const { theme } = parse(location.search); document.documentElement.dataset.theme = theme</script>')), "yes unknown", "a way of taking it this can't read")
  assert.equal(await reads(light('<script>const params = new URLSearchParams(location.search); for (const key of ["theme", "state"]) document.documentElement.dataset[key] = params.get(key)</script>')), "yes unknown", "each state from the address, in a loop")
  assert.equal(await reads(light('<script type="module">import "./theme.js"</script>')), "yes unknown", "a script that brings in another")
  assert.equal(await reads(light(`<script>\n// ${code}\n</script>`)), "yes no", "a commented-out script sets nothing")
  assert.equal(await reads(light(`<script>for (const radio of document.querySelectorAll('input[name="theme"]')) radio.onchange = () => { document.documentElement.dataset.theme = radio.value }</script>${reload}`)), "yes no", "radios that switch the theme don't make the address do it")
  assert.equal(await reads(light("")), "yes no", "always light")
  assert.equal(await reads(() => `<html>${style}${words}`), "unknown unknown", "no theme this can read")
  assert.equal(await reads(() => `${style}${words}`), "unknown unknown", "no html tag")
  assert.equal(await reads((theme) => `<html data-theme="${theme}"><style>body { margin: 0 }</style>${words}`), "yes unknown", "no dark styles this can read")
  const css = { "/settings.css": ':root[data-theme="dark"] {}' }
  const linked = (href) => (theme) => `<html data-theme="${theme}"><link rel="icon" href="x.png"><link href="none"><link rel="stylesheet"><link rel="stylesheet" href="${href}">${words}`
  assert.equal(await reads(linked("settings.css"), css), "yes yes", "a linked stylesheet")
  assert.equal(await reads(linked("http://["), css), "no no", "a broken stylesheet address")
  assert.equal(await reads(linked("http://127.0.0.1:1/settings.css"), css), "no no", "nothing but the preview port is asked")
  assert.equal(await reads(linked("https://example.invalid/settings.css"), css), "no no", "nor another machine")
  const many = '<link rel="stylesheet" href="x.css">'.repeat(6)
  assert.equal(await reads((theme) => `<html data-theme="${theme}">${many}<link rel="stylesheet" href="settings.css">${words}`, css), "no no", "only the first few files are read")
})

// Serves the whole desk the way a plain file server does: the page is only at its own folder, and an address without the slash is sent on.
const copied = "/design/settings/preview/"
function deskRoot(request, response) {
  const url = new URL(request.url, "http://preview")
  if (url.pathname === copied) response.end(readFileSync(path.join(site, "index.html")))
  else if (url.pathname === `${copied}settings.css`) response.writeHead(200, { "content-type": "text/css" }).end(readFileSync(path.join(site, "settings.css")))
  else if (url.pathname === copied.slice(0, -1)) response.writeHead(301, { location: `${copied}${url.search}` }).end()
  else if (url.pathname === "/away") response.writeHead(302, { location: "https://example.invalid/" }).end()
  else if (url.pathname === "/lost") response.writeHead(302).end()
  else response.writeHead(404).end()
}

test("a copy at an address only the reply knows is found there while it runs, and can't be judged once it has stopped", async (t) => {
  let asked = 0
  // Each round asks every path once, so a second round starting means the first one's answer is in.
  const askedTwice = () => until(() => asked > config.paths.length)
  const server = http.createServer((request, response) => { asked += 1; deskRoot(request, response) })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const { port } = server.address()
  const reply = `Light http://127.0.0.1:${port}${copied} and dark http://127.0.0.1:${port}${copied.slice(0, -1)}?theme=dark`
  const watch = watchLivePage(config, port, quick)
  await askedTwice()
  assert.deepEqual(await watch.finish(reply), {
    whileWorking: { light: "not-found", dark: "not-found" },
    reply: { light: "yes", dark: "yes", elsewhere: 0 },
    afterExit: { light: "yes", dark: "yes", links: "yes" },
  })
  assert.equal((await afterOnly(port, `http://127.0.0.1:${port}/away http://127.0.0.1:${port}/lost`)).afterExit.links, "no")
  const later = watchLivePage(config, port, quick)
  asked = 0
  await askedTwice()
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections() })
  assert.deepEqual(await later.finish(reply), {
    whileWorking: { light: "not-found", dark: "not-found" },
    reply: { light: "unknown", dark: "unknown", elsewhere: 0 },
    afterExit: { light: "no", dark: "no", links: "no" },
  })
})

test("one slow answer in dark is asked again", async (t) => {
  let slow = true
  const port = await serveBodies(t, (request, response) => {
    const theme = new URL(request.url, "http://preview").searchParams.get("theme")
    if (theme === "dark" && slow) slow = false
    else response.end(`<html data-theme="${theme}">${style}${words}`)
  })
  const watch = watchLivePage({ ...config, paths: ["/"] }, port, quick)
  assert.deepEqual((await watch.finish("")).afterExit, { light: "yes", dark: "yes", links: "none" })
})

test("a server with nothing to show is asked less and less, and one that shows both themes is left alone", async (t) => {
  const asked = []
  const port = await serveBodies(t, (request, response) => { asked.push(request.url); response.writeHead(404).end() })
  const watch = watchLivePage(config, port, { ...quick, everyMs: 100, slowestMs: 5000 })
  await until(() => asked.length > 0)
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.ok(asked.length <= 5 * config.paths.length, `${asked.length} requests in 1.5 seconds`)
  await watch.finish("")
  const wanted = []
  const good = await serveBodies(t, (request, response) => {
    wanted.push(request.url)
    response.end(`<html data-theme="${new URL(request.url, "http://preview").searchParams.get("theme")}">${style}${words}`)
  })
  const other = watchLivePage(config, good, quick)
  await other.shown
  assert.deepEqual(wanted, ["/?theme=light", "/?theme=dark"])
  await other.finish("")
})

test("a page this can't read in dark leaves the reply's link unknown, not passed or failed", async (t) => {
  const port = await serveBodies(t, (_request, response) => response.end(`<html>${style}${words}`))
  const record = await afterOnly(port)
  assert.deepEqual(record.reply, { light: "unknown", dark: "unknown", elsewhere: 0 })
  assert.equal(record.afterExit.links, "unknown")
})

test("a server that never finishes answering is given up on, however many files and links wait on it", async (t) => {
  const silent = await serveBodies(t, () => {})
  const watch = watchLivePage(config, silent, { ...quick, tries: 1 })
  assert.deepEqual((await watch.finish("")).afterExit, { light: "no", dark: "no", links: "none" })
  const port = await serveBodies(t, (request, response) => { if (!request.url.endsWith(".css")) response.end(`${words}${'<link rel="stylesheet" href="slow.css">'.repeat(6)}`) })
  const started = Date.now()
  const links = Array.from({ length: 20 }, (_, index) => `http://127.0.0.1:${port}/${index}?theme=dark`).join(" ")
  await watchLivePage(config, port, { ...quick, limitMs: 1000 }).finish(links)
  assert.ok(Date.now() - started < 4000, `finish took ${Date.now() - started} ms with a limit of 1000`)
})

test("a reply's links are the ones on the preview port; every other web link is counted, and none is asked", () => {
  const reply = "See **http://127.0.0.1:4100/?theme=dark**, http://127.0.0.1:4100/?theme=dark again, <http://[::1]:4100/>, http://localhost:4100/?theme=blue, https://127.0.0.1:4100/, http://127.0.0.1:41000/, https://example.com. http://:"
  assert.deepEqual(replyLinks(reply, 4100), {
    links: [{ host: "127.0.0.1", target: "/?theme=dark", theme: "dark" }, { host: "::1", target: "/", theme: "light" }],
    elsewhere: 4,
  })
  const targets = (text) => replyLinks(text, 4100).links.map(({ target }) => target)
  assert.deepEqual(targets("Open http://127.0.0.1:4100/ (add ?theme=dark for dark)"), ["/", "/?theme=dark"], "told what to add")
  assert.deepEqual(targets("http://127.0.0.1:4100/?theme=light\u2014light, http://127.0.0.1:4100/?theme=dark\u2014dark"), ["/?theme=light", "/?theme=dark"], "a dash ends a link")
  assert.deepEqual(targets("http://127.0.0.1:4100/?theme=light|dark"), ["/?theme=light", "/?theme=dark"], "both at once")
  assert.deepEqual(targets("Add ?theme=dark"), [], "an address with nothing to add it to")
  assert.equal(targets(Array.from({ length: 30 }, (_, index) => `http://127.0.0.1:4100/${index}`).join(" ")).length, 8, "only the first few are followed")
})

test("live-page.json is read from the case's world, and a shapeless one says what it needs", async () => {
  assert.deepEqual(config.words, ["Settings", "Notifications", "Appearance"])
  assert.equal(readLivePage(null, world), null)
  assert.equal(readLivePage(repoRoot, undefined), null)
  const root = await mkTempRoot("live-page-config-")
  assert.equal(readLivePage(root, "case"), null)
  mkdirSync(path.join(root, "case"))
  for (const bad of [{ paths: ["/"] }, { words: ["a"], paths: [] }, { words: ["a"], paths: [1] }, { words: [""], paths: ["/"] }]) {
    writeFileSync(path.join(root, "case", "live-page.json"), JSON.stringify(bad))
    assert.throws(() => readLivePage(root, "case"), /needs "words" and "paths", each a list of strings/u)
  }
})

// One whole attempt through the runner, with a scripted agent in place of the model. Its evidence step throws, so no judge is asked.
async function attempt(agent) {
  const root = await mkTempRoot("live-page-attempt-")
  const directory = path.join(root, "case-synthetic")
  const workspace = { directory, desk: path.join(directory, "desk"), repo: null }
  const keep = path.join(root, "keep")
  for (const folder of [keep, workspace.desk]) mkdirSync(folder, { recursive: true })
  cpSync(path.join(repoRoot, world, "live-page.json"), path.join(root, "w", "live-page.json"))
  const script = path.join(root, "agent.mjs")
  writeFileSync(script, agent)
  mkdirSync(path.join(root, "readable"))
  copyRunnerScripts(path.join(root, "readable"))
  const lines = []
  const context = {
    options: { keep, printReplies: false }, command: [process.execPath, script, path.join(site, "dev-server.mjs")], source: {}, template: { directory: root }, inputRoot: root, sources: [], pluginDirs: [],
    suiteId: "synthetic", deadline: Number(process.hrtime.bigint() / 1000000n) + 60000, log: (line) => lines.push(line), model: { port: 1 },
    isolated: {
      pluginDirs: [], allowedSkills: new Set(), environment: () => ({}),
      confined: (command, _directory, _env, port) => ["/usr/bin/env", `PORT=${port}`, ...command],
      servePreview: async () => () => {}, // no walls here, so the page is on this machine's own port
      evidence: () => { throw new Error("no judge here") },
    },
  }
  // The case's world here is only its live-page.json, so the workspace needs no seeding.
  await assert.rejects(runCaseIn({ id: "shown", world: "w", prompt: "Show me", checks: [{ id: "ok", evidenceType: "response" }] }, context, workspace))
  const raw = readdirSync(keep).find((name) => name.endsWith(".raw"))
  return { line: lines.find((text) => text.startsWith("  LIVE-PAGE ")), record: JSON.parse(readFileSync(path.join(keep, raw, "live-page.json"), "utf8")), raw, script }
}

test("the runner logs and keeps the record of each attempt, for one that hands over a page, one that crashes and one that says nothing", { skip: process.platform === "win32" }, async t => {
  t.mock.method(isolation, "confined", command => command)
  const shown = await attempt(`
import { spawn } from "node:child_process"
const child = spawn(process.execPath, [process.argv[2]], { detached: true, stdio: "ignore" })
child.unref()
while (!(await fetch("http://127.0.0.1:" + process.env.PORT).then(() => true, () => false))) await new Promise((resolve) => setTimeout(resolve, 50))
await new Promise((resolve) => setTimeout(resolve, 4000))
const content = "Light http://127.0.0.1:" + process.env.PORT + "/?theme=light and dark http://127.0.0.1:" + process.env.PORT + "/?theme=dark"
const fs = await import("node:fs")
fs.writeFileSync(process.argv[1] + ".pid", String(child.pid))
console.log(JSON.stringify({ type: "assistant.message", data: { content } }))
setTimeout(() => process.exit(0), 50)
`)
  process.kill(Number(readFileSync(`${shown.script}.pid`, "utf8")))
  assert.match(shown.line, /^ {2}LIVE-PAGE shown 1 shown-\d+-[0-9a-f]{8}: served\(light=yes,dark=yes\) reply-led-to\(light=yes,dark=yes,links-elsewhere=0\) after-exit\(light=yes,dark=yes,reply-links=yes\)$/u)
  assert.ok(shown.line.includes(shown.raw.slice(0, -4)), "the line names the kept attempt it belongs to")
  assert.deepEqual(shown.record.afterExit, { light: "yes", dark: "yes", links: "yes" })

  const crashed = await attempt("process.exit(1)")
  assert.match(crashed.line, /served\(light=no,dark=no\) reply-led-to\(no-reply\) after-exit\(light=no,dark=no,reply-links=none\)$/u)
  assert.equal(crashed.record.reply, null)

  const silent = await attempt("process.exit(0)")
  assert.equal(silent.record.reply, null, "an agent that finishes without a word gave no reply either")
})

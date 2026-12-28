import * as fs from "node:fs"; import * as path from "node:path"; import { spawnSync } from "node:child_process"; import { pathToFileURL } from "node:url"
const [,, tree, work, filter = "."] = process.argv
fs.mkdirSync(work, { recursive: true })
const win = process.platform === "win32"
const real = win ? "git" : spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim()
const fix = { correct: [{ wrong: "The port is 80.", right: "The port is 443.", checked: "the config" }] }
const cases = [
  ["A correct only, deferred", fix, {}],
  ["B correct and log, deferred", { ...fix, log: "Entry." }, {}],
  ["C correct only, draft in log, deferred", fix, { draft: true }],
  ["D correct only, ordinary", fix, { ordinary: true }],
  ["E entry's words inside an earlier waiting entry, this one wiped", { log: "Second." }, { waiting: "Also Second. done", wipe: "^Second" }],
  ["F same words already in HEAD, deferred", { log: "Entry." }, { seed: "seed\n\n## 2026-01-01 00:00\n\nEntry.\n" }],
  ["G several lines, CRLF and outer spaces, deferred", { log: "  one\r\ntwo\n\nthree é  \n" }, {}],
  ["H log only, ordinary, worker commits first", { log: "Entry." }, { ordinary: true, worker: "^Entry" }],
  ["I correct only, ordinary, worker commits first", fix, { ordinary: true, worker: "^Corrected the card" }],
  ["K 600-word log, deferred", { log: Array.from({ length: 600 }, (_, i) => `w${i % 97}`).join(" ") }, {}],
  ["L 1000-word log, deferred", { log: Array.from({ length: 1000 }, (_, i) => `w${i % 97}`).join(" ") }, {}],
  ["M 3000-word log, deferred", { log: Array.from({ length: 3000 }, (_, i) => `w${i % 97}`).join(" ") }, {}],
  ["W long log, dated heading, half an emoji, draft, deferred", { log: `Read (a+b).\n\n## 2026-01-01 00:00\n\n${"word ".repeat(12000)}\ud83d`, child_session: "c1", ...fix }, { draft: true }],
  ["X 100000-word log, deferred", { log: "word ".repeat(100000) }, {}],
  ["U 12000-word log, deferred", { log: Array.from({ length: 12000 }, (_, i) => `w${i % 97}`).join(" ") }, {}],
  ["V 12000-word log, ordinary, worker commits first", { log: Array.from({ length: 12000 }, (_, i) => `w${i % 97}`).join(" ") }, { ordinary: true, worker: "^w0 w1" }],
  ["N 3000-word log, ordinary, worker commits first", { log: Array.from({ length: 3000 }, (_, i) => `w${i % 97}`).join(" ") }, { ordinary: true, worker: "^w0 w1" }],
  ["O correct as JSON text, log, child session, deferred", { log: " a.*b \r\n(c) ", child_session: "child-1", correct: JSON.stringify(fix.correct) }, {}],
  ["P correct over two lines, regex characters, deferred", { correct: { wrong: " port\nis 80. ", right: " a|b\n $1 [x] ", checked: " c\n d " } }, { body: "The port\nis 80.\n" }],
  ["Q headings and draft after, deferred", { log: "A\n\n## 2026-01-01 00:00\n\nB" }, { draft: true }],
  ["R same entry already waiting, this one wiped", { log: "Second." }, { waiting: "Second.", wipe: "x^", wipeCount: true }],
  ["S log through a rewriting Git filter, deferred", { log: "Entry." }, { filter: true }],
  ["T correct and other fields, deferred", { ...fix, note: "a note", next_step: "go", status: "processing" }, {}],
  ["J first entry, no log.md yet, deferred", { log: "Entry." }, { nolog: true }],
]
for (const [name, input, o] of cases) {
  if (!new RegExp(filter).test(name) || (win && (o.wipe || o.worker))) continue
  const out = fs.realpathSync(fs.mkdtempSync(path.join(work, "t-"))), root = path.join(out, "desk"), bin = path.join(out, "bin"), log = path.join(root, "work/one/log.md")
  fs.mkdirSync(path.dirname(log), { recursive: true }); fs.mkdirSync(bin)
  const g = (...a) => { const r = spawnSync(real, ["-C", root, ...a], { encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : "ERR " + r.stderr }
  g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.com"); g("config", "user.name", "T")
  fs.writeFileSync(path.join(root, "work/one/task.md"), `---\nname: One\nstatus: drafting\n---\n\n# One\n\n${o.body ?? "The port is 80.\n"}`)
  if (!o.nolog) fs.writeFileSync(log, o.seed ?? "seed\n")
  if (o.filter) { g("config", "filter.r.clean", "tr a-z b-za"); g("config", "filter.r.smudge", "tr b-za a-z"); fs.writeFileSync(path.join(root, ".gitattributes"), "log.md filter=r\n") }
  g("add", "."); g("commit", "-q", "-m", "ctx")
  if (o.waiting) { const { task_update } = await import(pathToFileURL(path.join(tree, "plugins/desk/mcp/src/tools/task.js")).href); await task_update({ deskRoot: root, input: { track: "work", slug: "one", log: o.waiting }, schedulePush() {}, env: { ...process.env, DESK_PUBLICATION: "" }, spawnGit: spawnSync }) }
  if (o.draft) fs.appendFileSync(log, "DRAFT\n")
  const once = (test, act) => fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ ! -e '${out}/done' ] && ${o.wipeCount ? `[ "$(grep -c '^Second' '${log}')" = 2 ]` : `grep -q '${test}' '${log}' 2>/dev/null`}${o.worker ? ` && [ "$1 $2 $3" = "rev-parse --verify HEAD" ]` : ""}; then touch '${out}/done'; ${act}; fi\nexec '${real}' "$@"\n`, { mode: 0o755 })
  if (o.wipe) { fs.copyFileSync(log, path.join(out, "old")); once(o.wipe, `cat '${out}/old' > '${log}'`) }
  if (o.worker) once(o.worker, `'${real}' -C '${root}' commit -q -m worker -- work/one/log.md >/dev/null 2>&1`)
  const r = spawnSync(process.execPath, [path.join(tree, "plugins/desk/mcp/scripts/local-recovery.js"), "--root", root, "--operation", "task_update", ...(o.ordinary ? [] : ["--publication", "deferred"])], { encoding: "utf8", cwd: root, env: { ...process.env, ...(win ? {} : { PATH: `${bin}:${process.env.PATH}` }) }, input: JSON.stringify({ track: "work", slug: "one", ...input }), timeout: 150000 })
  let rep; try { rep = JSON.parse(r.stdout) } catch { rep = { code: r.stdout.slice(-500) + r.stderr.slice(-500) } }
  console.log(`## ${name}: exit ${r.status}`, JSON.stringify({ status: rep.status, code: rep.code, readback: rep.readback?.slice(0, 90), effects: rep.effects, log: rep.result?.log ?? rep.result?.commit, result: rep.result?.status }), "shim", fs.existsSync(path.join(out, "done")), "\n   HEAD", JSON.stringify(g("show", "HEAD:work/one/log.md")).slice(0, 420), "status", JSON.stringify(g("status", "--porcelain")))
}
process.exit(0)

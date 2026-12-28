import * as fs from "node:fs"; import * as path from "node:path"; import { spawnSync } from "node:child_process"; import { pathToFileURL } from "node:url"
const [,, tree, work] = process.argv
fs.mkdirSync(work, { recursive: true })
const { task_update } = await import(pathToFileURL(path.join(tree, "plugins/desk/mcp/src/tools/task.js")).href)
const real = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim()
for (const [name, waiting, input] of [["log-only, earlier entry waiting, this one wiped", true, { log: "Second." }], ["log-only, wiped", false, { log: "Second." }], ["combined, wiped", false, { log: "Second.", status: "processing" }], ["combined, earlier waiting, wiped", true, { log: "Second.", status: "processing" }]]) {
  const out = fs.realpathSync(fs.mkdtempSync(path.join(work, "s-"))), root = path.join(out, "desk"), bin = path.join(out, "bin"), log = path.join(root, "work/one/log.md")
  fs.mkdirSync(path.dirname(log), { recursive: true }); fs.mkdirSync(bin)
  const g = (...a) => spawnSync(real, ["-C", root, ...a], { encoding: "utf8" }).stdout.trim()
  g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.com"); g("config", "user.name", "T")
  fs.writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: drafting\n---\n\n# One\n"); fs.writeFileSync(log, "seed\n")
  g("add", "."); g("commit", "-q", "-m", "ctx")
  if (waiting) await task_update({ deskRoot: root, input: { track: "work", slug: "one", log: "First." }, schedulePush() {}, env: { ...process.env, DESK_PUBLICATION: "" }, spawnGit: spawnSync })
  fs.copyFileSync(log, path.join(out, "old"))
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ ! -e '${out}/done' ] && grep -q '^Second' '${log}' 2>/dev/null; then touch '${out}/done'; cat '${out}/old' > '${log}'; fi\nexec '${real}' "$@"\n`, { mode: 0o755 })
  const r = spawnSync(process.execPath, [path.join(tree, "plugins/desk/mcp/scripts/local-recovery.js"), "--root", root, "--operation", "task_update", "--publication", "deferred"], { encoding: "utf8", cwd: root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, input: JSON.stringify({ track: "work", slug: "one", ...input }), timeout: 150000 })
  let rep; try { rep = JSON.parse(r.stdout) } catch { rep = { code: r.stdout.slice(-500) + r.stderr.slice(-500) } }
  console.log(`## ${name}: exit ${r.status}`, JSON.stringify({ code: rep.code, effects: rep.effects, log: rep.result?.log ?? rep.result?.commit }), "wiped", fs.existsSync(path.join(out, "done")), "HEAD", JSON.stringify(g("show", "HEAD:work/one/log.md")), "disk", JSON.stringify(fs.readFileSync(log, "utf8")))
}
process.exit(0)

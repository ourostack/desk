import * as fs from "node:fs"; import * as path from "node:path"; import { spawnSync } from "node:child_process"
const [,, tree, work] = process.argv
fs.mkdirSync(work, { recursive: true })
for (const [name, input, draft] of [["log-only no draft", { log: "Entry." }, false], ["log-only draft", { log: "Entry." }, true], ["combined draft", { log: "Entry.", status: "processing" }, true]]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(work, "r-")))
  const g = (...a) => { const r = spawnSync("git", ["-C", root, ...a], { encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : "ERR " + r.stderr }
  g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.com"); g("config", "user.name", "T")
  fs.mkdirSync(path.join(root, "work/one"), { recursive: true })
  fs.writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: drafting\n---\n\n# One\n")
  fs.writeFileSync(path.join(root, "work/one/log.md"), "seed\n")
  g("add", "."); g("commit", "-q", "-m", "ctx")
  if (draft) fs.appendFileSync(path.join(root, "work/one/log.md"), "DRAFT\n")
  const r = spawnSync(process.execPath, [path.join(tree, "plugins/desk/mcp/scripts/local-recovery.js"), "--root", root, "--operation", "task_update", "--publication", "deferred"], { encoding: "utf8", cwd: root, input: JSON.stringify({ track: "work", slug: "one", ...input }), timeout: 150000 })
  let rep; try { rep = JSON.parse(r.stdout) } catch { rep = { raw: r.stdout.slice(-800), err: r.stderr.slice(-800) } }
  console.log(`## recovery ${name}: exit ${r.status}`, JSON.stringify({ status: rep.status, code: rep.code, effects: rep.effects, result: rep.result, queued: rep.queued, readback: rep.readback?.slice(0, 260), raw: rep.raw, err: rep.err }))
  console.log("   HEAD log:", JSON.stringify(g("show", "HEAD:work/one/log.md")), "status:", JSON.stringify(g("status", "--porcelain")))
}
process.exit(0)

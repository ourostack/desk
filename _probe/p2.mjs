import { pathToFileURL } from "node:url"
import * as path from "node:path"
import * as fs from "node:fs"
import { spawnSync } from "node:child_process"
const [,, tree, workdir, filter] = process.argv
const S = path.join(tree, "plugins/desk/mcp/src")
const { task_update, task_archive } = await import(pathToFileURL(path.join(S, "tools/task.js")).href)
const { commitDeskLogLocally } = await import(pathToFileURL(path.join(S, "tools/task-log.js")).href)
const { moveTask, renameTrack } = await import(pathToFileURL(path.join(S, "tools/move.js")).href)
const { withPublicationMode } = await import(pathToFileURL(path.join(S, "runtime/publication-mode.js")).href)
const { commitWaitingLogs, waitingLogs } = await import(pathToFileURL(path.join(S, "runtime/append-lane.js")).href)
const { readLogRecords, checkoutOf } = await import(pathToFileURL(path.join(S, "runtime/log-entries.js")).href)
const D = { ...process.env, DESK_PUBLICATION: "deferred" }, O = { ...process.env, DESK_PUBLICATION: "" }
const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: done\ncreated: 2026-01-01\nupdated: 2026-01-01\nevidence:\n  kind: pr\n  ref: https://github.com/example-org/example-repo/pull/7\n  recorded_at: 2026-01-01T00:00:00.000Z\n---\n\n# Existing work\n\n**Next step:** Keep going.\n"
fs.mkdirSync(workdir, { recursive: true })
const g = (cwd, ...a) => { const r = spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" }); return r.status === 0 ? r.stdout.trimEnd() : `ERR(${r.stderr.trim().slice(0, 120)})` }
let n = 0
function fx(slugs = [], sub = "") {
  const outer = fs.realpathSync(fs.mkdtempSync(path.join(workdir, `d${n++}-`)))
  const top = path.join(outer, "desk"), root = path.join(top, sub), origin = path.join(outer, "o.git")
  fs.mkdirSync(root, { recursive: true })
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]); g(outer, "init", "-q", "-b", "main", top)
  g(top, "config", "user.email", "t@example.com"); g(top, "config", "user.name", "T")
  for (const s of ["existing", ...slugs]) { fs.mkdirSync(path.join(root, "track", s), { recursive: true }); fs.writeFileSync(path.join(root, "track", s, "task.md"), CARD) }
  fs.writeFileSync(path.join(root, "track/track.md"), "---\nschema_version: 1\ntitle: Track\nstatus: active\n---\n\n# Track\n")
  g(top, "add", "."); g(top, "commit", "-q", "-m", "ctx"); g(top, "remote", "add", "origin", origin); g(top, "push", "-q", "-u", "origin", "main"); g(top, "remote", "set-head", "origin", "main")
  return { outer, top, root, origin }
}
const L = "track/existing/log.md"
const seed = (root, t = "seed\n", s = "existing") => { fs.writeFileSync(path.join(root, `track/${s}/log.md`), t); g(root, "add", `track/${s}/log.md`); g(root, "commit", "-q", "-m", "seed") }
const up = (root, input, env = D, spawnGit = spawnSync) => tryit(() => task_update({ deskRoot: root, input: { track: "track", slug: "existing", ...input }, schedulePush() {}, env, spawnGit }))
const arch = (root, slug = "existing", env = D) => tryit(() => task_archive({ deskRoot: root, input: { track: "track", slug }, schedulePush() {}, env }))
const mv = (root, input = { to_slug: "renamed" }, env = D) => tryit(() => moveTask({ deskRoot: root, input: { track: "track", slug: "existing", ...input }, schedulePush() {}, env }))
const tryit = async (f) => { try { return await f() } catch (e) { return { THROWN: e.code ?? e.message.slice(0, 200) } } }
const pick = (r) => r.THROWN ? r : Object.fromEntries(["status", "commit", "committer", "desk_push", "uncommitted_text", "log", "to"].filter((k) => k in r).map((k) => [k, typeof r[k] === "string" ? r[k].slice(0, 60) : r[k]]))
const show = (l, v) => console.log(`  ${l}: ${typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v)}`)
const st = (root) => g(root, "status", "--porcelain")
const head = (root, f = L) => g(root, "show", `HEAD:./${f}`)
const E2 = (root) => (g(root, "show", `HEAD:${L}`).match(/^E2$/gm) ?? []).length
const recs = (root) => readLogRecords(checkoutOf(root)).length
// Runs one deferred update of E2 and hands every Git call to `at(k, isWrite)`.
async function sweep(name, prep, act, input = { log: "E2" }) {
  const out = {}
  let k = 0, total = 1, bad = []
  for (; k < total && k < 90; k++) {
    const { root } = fx(); const ctx = await prep(root); let n = 0, fired = false
    const f = path.join(root, L)
    const sg = (c, a, o) => {
      const has = fs.existsSync(f) && /^E2$/m.test(fs.readFileSync(f, "utf8"))
      if (!has && !fired) return spawnSync(c, a, o)
      if (n++ === k && !fired) { fired = true; const r = act(root, ctx, c, a, o); if (r) return r }
      return spawnSync(c, a, o)
    }
    const r = await up(root, input, D, sg); total = Math.max(total, n)
    const reply = r.THROWN ? "THROWN " + r.THROWN : (r.log?.commit ?? r.commit)
    const key = `${reply} HEAD=${E2(root)} disk=${fs.existsSync(f) && /^E2$/m.test(fs.readFileSync(f, "utf8"))} records=${recs(root)}`
    ;(out[key] ??= []).push(k)
    if (fired) { const later = commitWaitingLogs(root); const c = E2(root); if (c > 1) bad.push(`k${k} doubled after ${later}`) }
  }
  show(name + " calls", total); for (const [q, ks] of Object.entries(out)) show(q, ks.join(",")); if (bad.length) show("BAD", bad)
}
const waitingE1 = async (root) => { seed(root); await up(root, { log: "E1" }, O); return fs.readFileSync(path.join(root, L), "utf8") }
const justSeed = async (root) => { seed(root); return "seed\n" }
const fail = { status: null, signal: "SIGTERM", stdout: "", stderr: "", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) }
const P = {
  async W1_wipe_with_E1() { await sweep("wipe", waitingE1, (root, old) => { fs.writeFileSync(path.join(root, L), old) }) },
  async W2_wipe_alone() { await sweep("wipe", justSeed, (root, old) => { fs.writeFileSync(path.join(root, L), old) }) },
  async W3_other_worker() { await sweep("worker", justSeed, (root) => { commitWaitingLogs(root) }) },
  async W4_other_worker_with_E1() { await sweep("worker", waitingE1, (root) => { commitWaitingLogs(root) }) },
  async W5_one_call_times_out() { await sweep("timeout", justSeed, () => fail) },
  async W6_one_call_answer_lost() { await sweep("lost", justSeed, (r, x, c, a, o) => { spawnSync(c, a, o); return fail }) },
  async W7_other_commits_all() { await sweep("commit -a", justSeed, (root) => { g(root, "commit", "-qam", "theirs") }) },
  async X1_log_deleted_header_in_head() { const { root } = fx(); await up(root, { log: "E1" }); fs.rmSync(path.join(root, L)); show("reply", pick(await up(root, { log: "E2" }))); show("HEAD E2", E2(root)); show("records", recs(root)); show("status", st(root)) },
  async X2_same_words_twice_waiting_one_wiped() { const { root } = fx(); seed(root); const f = path.join(root, L); await up(root, { log: "E2" }, O); const old = fs.readFileSync(f, "utf8"); let d = false; const sg = (c, a, o) => { if (!d && fs.readFileSync(f, "utf8").match(/^E2$/gm)?.length === 2) { d = true; fs.writeFileSync(f, old) } return spawnSync(c, a, o) }; show("reply", pick(await up(root, { log: "E2" }, D, sg))); show("wiped", d); show("HEAD E2", E2(root)); show("records", recs(root)) },
  async X3_combined_draft() { const { root } = fx(); seed(root); fs.appendFileSync(path.join(root, L), "DRAFT\n"); const r = await up(root, { log: "E2", body: "# Existing work\n\n**Next step:** Other.\n" }); show("reply", r.THROWN ? r : { status: r.status, log: r.log }); show("HEAD E2", E2(root)); show("draft in history", g(root, "log", "-p", "--all").includes("+DRAFT")) },
  async X4_new_log() { const { root } = fx(); show("reply", pick(await up(root, { log: "E2" }))); show("HEAD E2", E2(root)); show("records", recs(root)); show("status", st(root)); show("archive", pick(await arch(root))) },
}
for (const [k, f] of Object.entries(P)) { if (filter && !new RegExp(filter).test(k)) continue; const t = Date.now(); console.log(`## ${k}`); try { await f() } catch (e) { console.log("  PROBE ERROR", e.stack.slice(0, 400)) } console.log(`  (${Date.now() - t} ms)`) }
process.exit(0)

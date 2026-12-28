import { test } from "node:test"
import * as path from "node:path"
import { promises as fs, writeFileSync, mkdirSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"
import { mkTempDeskRoot } from "./_helpers.js"
const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: done\ncreated: 2026-01-01\nupdated: 2026-01-01\nevidence:\n  kind: pr\n  ref: https://github.com/example-org/example-repo/pull/7\n  recorded_at: 2026-01-01T00:00:00.000Z\n---\n\n# Existing work\n\n**Next step:** Keep going.\n"
const D = { ...process.env, DESK_PUBLICATION: "deferred" }
const g = (c, ...a) => { const r = spawnSync("git", ["-C", c, ...a], { encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : `ERR ${r.status} ${r.stderr.trim()}` }
async function fx({ sub = "", card = "track/existing" } = {}) {
  const outer = await mkTempDeskRoot(); const repo = path.join(outer, "desk"); const origin = path.join(outer, "origin.git"); const wt = path.join(outer, "wt")
  mkdirSync(repo); spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]); g(repo, "init", "-q", "-b", "main"); g(repo, "config", "user.email", "t@example.com"); g(repo, "config", "user.name", "T")
  const root = path.join(repo, sub)
  mkdirSync(path.join(root, card), { recursive: true }); writeFileSync(path.join(root, card, "task.md"), CARD)
  mkdirSync(path.join(root, "notes"), { recursive: true }); writeFileSync(path.join(root, "notes/a.md"), "before\n"); writeFileSync(path.join(root, "notes/gone.md"), "x\n")
  writeFileSync(path.join(root, card, "log.md"), "# Log\n\nseed\n")
  g(repo, "add", "."); g(repo, "commit", "-qm", "seed"); g(repo, "remote", "add", "origin", origin); g(repo, "push", "-q", "-u", "origin", "main"); g(repo, "remote", "set-head", "origin", "main")
  g(repo, "worktree", "add", "-q", "-b", "lane", wt, "origin/main")
  return { root, repo, origin, wt }
}
const call = async (env, f) => { try { return await withPublicationMode(env, f) } catch (e) { return { threw: e.code, m: e.message.slice(0, 300) } } }
const say = (k, v) => console.log(`PROBE ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
test("A foreign draft, deferred log, then unarchive", async () => {
  const { root } = await fx({ card: "track/_archive/existing" }); const rel = "track/_archive/existing/log.md"
  writeFileSync(path.join(root, rel), "# Log\n\nseed\n\nOPERATOR DRAFT not saved\n")
  const id = { track: "track", slug: "existing" }
  const logged = await call(D, () => task_update({ deskRoot: root, input: { ...id, log: "Desk entry." }, schedulePush() {}, env: D }))
  say("A log", { commit: logged.commit, committer: logged.committer, push: logged.desk_push, threw: logged.threw, m: logged.m })
  say("A HEAD before move", g(root, "log", "--oneline"))
  const moved = await call(D, () => task_update({ deskRoot: root, input: { ...id, unarchive: true }, schedulePush() {}, env: D }))
  say("A move", moved); say("A log commits", g(root, "log", "--stat", "--format=%h %s"))
  say("A draft in HEAD", String(/OPERATOR DRAFT/.test(g(root, "show", "HEAD:track/existing/log.md"))))
})
test("C subfolder desk", async () => {
  const { root, repo } = await fx({ sub: "desk" })
  const id = { track: "track", slug: "existing" }
  const logged = await call(D, () => task_update({ deskRoot: root, input: { ...id, log: "Desk entry." }, schedulePush() {}, env: D }))
  say("C log", { commit: logged.commit, committer: logged.committer, threw: logged.threw, m: logged.m }); say("C status", g(repo, "status", "--porcelain"))
  say("C archive", await call(D, () => task_archive({ deskRoot: root, input: id, schedulePush() {}, env: D })))
})
test("H ordinary saves", async () => {
  for (const [name, paths, linked] of [["folder", ["notes"], false], ["deletion", ["notes/gone.md"], false], ["file", ["notes/a.md"], false], ["pattern", ["notes/*.md"], false], ["wt :/", [":/notes/a.md"], true], ["wt pattern+plain", ["notes/*.md", "notes/a.md"], true], ["wt folder", ["notes"], true]]) {
    const f = await fx(); const root = linked ? f.wt : f.root
    writeFileSync(path.join(root, "notes/a.md"), "after\n"); if (name !== "file") await fs.rm(path.join(root, "notes/gone.md"))
    let pushes = 0
    const r = await call({}, () => desk_save({ deskRoot: root, input: { paths, message: "Save" }, schedulePush() { pushes++; return "pending" }, env: { ...process.env } }))
    const { desk_note, desk_commit_note, ...short } = r
    say(`H ${name}`, { short, pushes, head: g(root, "log", "-1", "--format=%h %s", "--stat"), remote: g(f.origin, "show", "main:notes/a.md"), remoteGone: g(f.origin, "cat-file", "-e", "main:notes/gone.md"), left: g(root, "status", "--porcelain") })
  }
})

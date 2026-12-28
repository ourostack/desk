// Reader's probe: every case ends by failing with what it saw.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { mkTempDeskRoot } from "./_helpers.js"
const raw = (cwd, ...a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" })
const git = (cwd, ...a) => { const r = raw(cwd, ...a); assert.equal(r.status, 0, a.join(" ") + r.stderr); return r.stdout.trimEnd() }
async function fx(linked, sub) {
  const base = await mkTempDeskRoot(), main = path.join(base, "desk"), origin = path.join(base, "o.git")
  const inner = path.join(main, sub)
  await fs.mkdir(path.join(inner, "notes"), { recursive: true })
  for (const n of ["a.md", "b.md", "c.md"]) writeFileSync(path.join(inner, "notes", n), `${n} with enough text to be seen as a rename\n`)
  writeFileSync(path.join(inner, "other.md"), "other\n")
  git(base, "init", "-q", "--bare", "-b", "main", origin); git(base, "init", "-q", "-b", "main", main)
  git(main, "config", "user.email", "t@example.com"); git(main, "config", "user.name", "T")
  git(main, "add", "."); git(main, "commit", "-qm", "seed"); git(main, "remote", "add", "origin", origin)
  git(main, "push", "-q", "-u", "origin", "main"); git(main, "remote", "set-head", "origin", "main")
  let top = main
  if (linked) { top = path.join(base, "wt"); git(main, "worktree", "add", "-q", "-b", "lane", top, "origin/main") }
  return { top, root: path.join(top, sub), origin, start: git(top, "rev-parse", "HEAD") }
}
const w = (f, n, t) => writeFileSync(path.join(f.root, n), t)
const cases = {
  stagedAdd: [(f) => { w(f, "notes/new.md", "new\n"); git(f.root, "add", "notes/new.md") }, [["notes/new.md"], ["notes/*.md"], ["notes"]]],
  stagedEdit: [(f) => { w(f, "notes/a.md", "edit\n"); git(f.root, "add", "notes/a.md") }, [["notes/a.md"], ["notes/*.md"], ["notes"]]],
  stagedDelete: [(f) => { git(f.root, "rm", "-q", "notes/a.md") }, [["notes/a.md"], ["notes/*.md"], ["notes"]]],
  stagedEditThenMore: [(f) => { w(f, "notes/a.md", "edit\n"); git(f.root, "add", "notes/a.md"); w(f, "notes/a.md", "edit\nmore\n") }, [["notes/a.md"], ["notes/*.md"]]],
  move: [(f) => { git(f.root, "mv", "notes/a.md", "moved.md") }, [["notes/a.md"], ["moved.md"], ["notes"], ["notes/*.md"], ["notes/a.md", "moved.md"], ["notes/*.md", "mov*.md"]]],
  exclude: [(f) => { w(f, "notes/a.md", "edit\n"); w(f, "notes/b.md", "PRIVATE\n"); w(f, "other.md", "OTHER STAGED\n"); git(f.root, "add", "other.md") }, [["notes", ":!notes/b.md"], ["notes/*.md", ":!notes/b.md"], ["notes/*.md", ":(exclude)notes/b.md"]]],
  excludeStaged: [(f) => { w(f, "notes/a.md", "edit\n"); w(f, "notes/b.md", "PRIVATE\n"); w(f, "other.md", "OTHER STAGED\n"); git(f.root, "add", ".") }, [["notes", ":!notes/b.md"], ["notes/*.md", ":!notes/b.md"]]],
  plain: [(f) => { w(f, "notes/a.md", "edit\n"); w(f, "other.md", "OTHER STAGED\n"); git(f.root, "add", "other.md") }, [["notes/a.md"], ["notes"], ["notes/*.md"], ["."], [":/"]]],
}
for (const [name, [prep, lists]] of Object.entries(cases)) for (const paths of lists) for (const linked of [false, true]) for (const sub of ["move", "plain", "stagedAdd", "exclude"].includes(name) ? ["", "desk"] : [""])
  test(`READERPROBE save ${name} ${JSON.stringify(paths)} ${linked} ${sub}`, async () => {
    const f = await fx(linked, sub)
    prep(f)
    let answer
    try { const r = await desk_save({ deskRoot: f.root, input: { paths, message: "probe" }, schedulePush() {} }); answer = { status: r.status, reason: r.commit?.reason?.slice(0, 200), pushed: r.desk_pushed, id: r.desk_commit !== undefined, unknown: r.desk_commit_unknown } } catch (e) { answer = `ERR ${e.code}: ${e.message.slice(0, 160)}` }
    assert.fail(`PROBE ${name} ${JSON.stringify(paths)} ${linked ? "worktree" : "ordinary"}/${sub} ${JSON.stringify({ answer, head: git(f.top, "diff", "--no-renames", "--name-status", f.start, "HEAD"), remote: git(f.origin, "diff", "--no-renames", "--name-status", f.start, "main"), left: git(f.top, "status", "--porcelain") })}`)
  })

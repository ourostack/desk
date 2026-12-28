// Reader's probe: every case ends by failing with what it saw.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, readFileSync, writeFileSync, appendFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { mkTempDeskRoot } from "./_helpers.js"
const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: done\ncreated: 2026-01-01\nupdated: 2026-01-01\nevidence:\n  kind: pr\n  ref: https://github.com/example-org/example-repo/pull/7\n  recorded_at: 2026-01-01T00:00:00.000Z\n---\n\n# Existing work\n\n**Next step:** Keep going.\n"
const deferred = { ...process.env, DESK_PUBLICATION: "deferred" }
const raw = (cwd, ...a) => spawnSync("git", ["-C", cwd, ...a])
const git = (cwd, ...a) => { const r = raw(cwd, ...a); assert.equal(r.status, 0, a.join(" ") + r.stderr); return String(r.stdout).trim() }
async function fx(seed, sub = "") {
  const top = path.join(await mkTempDeskRoot(), "desk"), root = path.join(top, sub)
  await fs.mkdir(path.join(root, "track/existing"), { recursive: true })
  git(path.dirname(top), "init", "-q", "-b", "main", top)
  git(top, "config", "user.email", "t@example.com"); git(top, "config", "user.name", "T")
  await fs.writeFile(path.join(root, "track/existing/task.md"), CARD)
  const log = path.join(root, "track/existing/log.md")
  if (seed) writeFileSync(log, seed)
  git(top, "add", "."); git(top, "commit", "-qm", "seed")
  return { top, root, log, start: git(top, "rev-parse", "HEAD") }
}
const up = async (root, log, env = process.env) => { try { return (await task_update({ deskRoot: root, input: { track: "track", slug: "existing", log }, schedulePush() {}, env })).commit } catch (e) { return `ERR ${e.code}` } }
const act = async (f, move) => {
  process.env.DESK_PUBLICATION = "deferred"
  try {
    if (move === "archive") return (await task_archive({ deskRoot: f.root, input: { track: "track", slug: "existing" }, schedulePush() {}, env: deferred })).status
    return (await moveTask({ deskRoot: f.root, input: { track: "track", slug: "existing", to_slug: "renamed" }, schedulePush() {}, env: deferred })).status
  } catch (e) { return `ERR ${e.code}: ${e.message.slice(0, 160)}` } finally { delete process.env.DESK_PUBLICATION }
}
const see = (f) => {
  const commits = git(f.top, "log", "--reverse", "--format=%h %s", `${f.start}..HEAD`).split("\n").filter(Boolean)
  const logs = commits.map((c) => { const id = c.split(" ")[0]; const file = git(f.top, "ls-tree", "-r", "--name-only", id).split("\n").find((n) => /log\.md$/.test(n)); return [c, file, file && raw(f.top, "show", `${id}:${file}`).stdout.toString("latin1")] })
  return { logs, status: git(f.top, "status", "--porcelain") }
}
const S = "# Log\n\nseed\n"
const cases = {
  crlf: [S.replaceAll("\n", "\r\n"), async (f) => [await up(f.root, "One."), await up(f.root, "Two.")]],
  invalid: [Buffer.concat([Buffer.from("# Log\n\nseed "), Buffer.from([0x93, 0x41, 0x94, 10])]), async (f) => [await up(f.root, "One é."), await up(f.root, "Two.")]],
  draftBetween: [S, async (f) => { const a = await up(f.root, "One."); appendFileSync(f.log, "\nDRAFT\n"); return [a, await up(f.root, "Two.")] }],
  draftAfter: [S, async (f) => { const a = await up(f.root, "One."); appendFileSync(f.log, "\nDRAFT\n"); return [a] }],
  draftEditsSeed: [S, async (f) => { writeFileSync(f.log, S.replace("seed", "DRAFT")); return [await up(f.root, "One.")] }],
  committedBetween: [S, async (f) => { const a = await up(f.root, "One."); git(f.root, "commit", "-qam", "person commits log"); return [a, await up(f.root, "Two.")] }],
  editedAndCommittedBetween: [S, async (f) => { const a = await up(f.root, "One."); appendFileSync(f.log, "\nperson text\n"); git(f.root, "commit", "-qam", "person commits log"); return [a, await up(f.root, "Two.")] }],
  headerOnlyDraft: [null, async (f) => { writeFileSync(f.log, "# My header DRAFT\n"); return [await up(f.root, "One.")] }],
  draftStagedThenEntry: [S, async (f) => { appendFileSync(f.log, "\nDRAFT\n"); git(f.root, "add", "."); return [await up(f.root, "One.")] }],
  draftEntryThenStagedAll: [S, async (f) => { appendFileSync(f.log, "\nDRAFT\n"); const a = await up(f.root, "One."); git(f.root, "add", "."); return [a] }],
  newDraftEntryThenStagedAll: [null, async (f) => { writeFileSync(f.log, "DRAFT\n"); const a = await up(f.root, "One."); git(f.root, "add", "."); return [a] }],
  duplicate: [S, async (f) => [await up(f.root, "Same."), await up(f.root, "Same."), await up(f.root, "Same.")]],
  oneStagedOneNot: [S, async (f) => { const a = await up(f.root, "One."); git(f.root, "add", "."); return [a, await up(f.root, "Two.")] }],
  stagedOtherDraftThenOwn: [S, async (f) => { writeFileSync(f.log, S + "\nDRAFT\n"); git(f.root, "add", "."); writeFileSync(f.log, S); return [await up(f.root, "One.")] }],
  otherSessionEntry: [S, async (f) => { appendFileSync(f.log, "\n## 2026-12-26 10:00\n\nOther session's entry.\n"); return [await up(f.root, "One.")] }],
  autocrlf: [S, async (f) => { git(f.root, "config", "core.autocrlf", "true"); writeFileSync(f.log, S.replaceAll("\n", "\r\n")); return [await up(f.root, "One."), await up(f.root, "Two.")] }],
  deferredThenOrdinaryMix: [S, async (f) => [await up(f.root, "One.", deferred), await up(f.root, "Two."), await up(f.root, "Three.", deferred)]],
  executable: [S, async (f) => { await fs.chmod(f.log, 0o755); git(f.root, "commit", "-qam", "mode"); return [await up(f.root, "One."), await up(f.root, "Two.")] }],
}
for (const [name, [seed, run]] of Object.entries(cases)) for (const sub of name === "crlf" || name === "draftBetween" ? ["", "desk"] : [""]) for (const move of ["rename", ...(["crlf", "draftBetween", "draftEntryThenStagedAll"].includes(name) ? ["archive"] : [])])
  test(`READERPROBE log ${name} ${sub} ${move}`, async () => {
    const f = await fx(seed, sub)
    const wrote = await run(f)
    const answer = await act(f, move)
    assert.fail(`PROBE ${name}/${sub}/${move} ${JSON.stringify({ wrote, answer, ...see(f), disk: spawnSync("cat", [f.log]).stdout.toString("latin1").slice(-200) })}`)
  })

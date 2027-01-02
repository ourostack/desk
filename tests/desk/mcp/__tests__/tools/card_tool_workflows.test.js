// Card tool workflows: a card in a sibling desk (#1394), many resource rows in one commit (#1393), a signoff refusal that names the next call (#1391),
// and no hash quoted from a hosted desk's unpushed commit (#1389). Every desk here is a synthetic temp folder.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, realpathSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { callTool, settleMember, waitForStatusInspection } from "../../../../../plugins/desk/mcp/src/server.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { taskSignoff } from "../../../../../plugins/desk/mcp/src/tools/task-signoff.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { idleSearchEngine, startInProcess } from "../runtime/_in_process_desk.js"
import { mkTempDeskRoot } from "./_helpers.js"

const git = (cwd, ...args) => {
  const run = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`)
  return run.stdout.trim()
}
const gitDesk = async () => {
  const root = realpathSync(await mkTempDeskRoot())
  git(root, "init", "-q", "-b", "main")
  git(root, "config", "user.email", "test@example.com")
  git(root, "config", "user.name", "Test")
  await fs.writeFile(path.join(root, "README.md"), "desk\n")
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "init")
  return root
}
const count = (root) => Number(git(root, "rev-list", "--count", "HEAD"))
const card = (root, input) => task_create({ deskRoot: root, input: { track: "t", slug: "work", title: "Work", ...input }, schedulePush() {} })
const noPush = { schedulePush() {} }

async function registry(...desks) {
  const home = realpathSync(await mkTempDeskRoot())
  const file = path.join(home, "desks.md")
  const rows = desks.map(([name, where]) => `| ${name} | ${where} | sample/${name} |`).join("\n")
  await fs.writeFile(file, `| desk | local path | repo |\n|---|---|---|\n${rows}\n`)
  return { home, env: { ...process.env, HOME: home, DESK_REGISTRY: file } }
}
const call = (root, name, input, env) => callTool({ deskRoot: root, name, input, env })
const answer = (res) => JSON.parse(res.content[0].text)

async function saveState(root) {
  return {
    head: git(root, "rev-parse", "HEAD"),
    index: git(root, "ls-files", "--stage"),
    status: git(root, "status", "--porcelain", "--untracked-files=all"),
    draft: await fs.readFile(path.join(root, "README.md"), "utf8"),
  }
}

test("desk_save commits paths and file contents in the selected desk without touching the bound draft or index", async () => {
  const bound = await gitDesk()
  const other = await gitDesk()
  const { env } = await registry(["reports", other])
  await fs.writeFile(path.join(bound, "README.md"), "staged\n")
  git(bound, "add", "README.md")
  await fs.writeFile(path.join(bound, "README.md"), "draft\n")
  const before = await saveState(bound)
  await fs.writeFile(path.join(other, "README.md"), "by hand\n")
  for (const [input, expected] of [
    [{ desk: "reports", paths: ["README.md"] }, "by hand"],
    [{ desk: other, files: [{ path: "README.md", content: "sent\n" }] }, "sent"],
  ]) {
    const head = git(other, "rev-parse", "HEAD")
    const saved = answer(await call(bound, "desk_save", { ...input, message: "save report" }, env))
    assert.equal(saved.status, "committed", JSON.stringify(saved))
    assert.equal(saved.desk_root, other)
    assert.equal(saved.desk_commit, git(other, "rev-parse", "--short", "HEAD"))
    assert.equal(git(other, "rev-parse", "HEAD^"), head)
    assert.equal(git(other, "show", "HEAD:README.md"), expected)
    assert.deepEqual(await saveState(bound), before)
  }
  const again = answer(await call(bound, "desk_save", { desk: "sample/reports", paths: ["README.md"], message: "already saved" }, env))
  assert.equal(again.status, "nothing_to_commit")
  assert.equal(again.desk_root, other)
  assert.deepEqual(await saveState(bound), before)
})

test("a retry offered while a sibling's index is locked stays on that desk", async () => {
  const bound = await gitDesk()
  const other = await gitDesk()
  const { env } = await registry(["reports", other])
  await fs.writeFile(path.join(bound, "README.md"), "unrelated draft\n")
  await fs.writeFile(path.join(other, "README.md"), "report\n")
  const before = await saveState(bound)
  const lock = path.join(other, ".git", "index.lock")
  await fs.writeFile(lock, `Desk process ${process.pid} is repairing this checkout to ${git(other, "rev-parse", "HEAD")}. Its prepared index is index.desk-${process.pid}.\n`)
  const refused = answer(await call(bound, "desk_save", { desk: "reports", paths: ["README.md"], message: "report" }, env))
  const retry = refused.commit.route_around.steps.find(step => step.tool === "desk_save")
  await fs.unlink(lock)
  const saved = answer(await call(bound, retry.tool, retry.arguments, env))
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(git(other, "show", "HEAD:README.md"), "report")
  assert.deepEqual(await saveState(bound), before)
})

test("desk_save names the bound root only when explicitly selected, even through a link", async () => {
  const bound = await gitDesk()
  const { env, home } = await registry()
  const link = path.join(home, "linked")
  await fs.symlink(bound, link, "junction")
  const local = answer(await call(bound, "desk_save", { files: [{ path: "README.md", content: "local\n" }], message: "local", desk: link }, env))
  assert.equal(local.desk_root, bound)
  assert.equal(git(bound, "show", "HEAD:README.md"), "local")
  const omitted = answer(await call(bound, "desk_save", { paths: ["README.md"], message: "already saved" }, env))
  assert.equal(omitted.status, "nothing_to_commit")
  assert.equal(omitted.desk_root, undefined)
})

test("desk_save checks the selected registry entry, member and every path before writing or staging", async () => {
  const bound = await gitDesk()
  const solo = await gitDesk()
  const team = await gitDesk()
  const { home, env } = await registry(["reports", solo], ["gone", path.join(solo, "missing")])
  await fs.appendFile(env.DESK_REGISTRY, `\n| crew | local path | repo |\n|---|---|---|\n| team | ${team} | sample/team |\n`)
  await fs.mkdir(path.join(bound, "_meta"))
  await fs.writeFile(path.join(bound, "_meta", "desks.md"), `| desk | local path | repo |\n|---|---|---|\n| local | ${home} | sample/local |\n`)
  await fs.mkdir(path.join(team, "_meta"))
  await fs.mkdir(path.join(team, "desks", "sam"), { recursive: true })
  await fs.writeFile(path.join(team, "_meta", "desks.md"), "| alias | identity | path |\n|---|---|---|\n| sam | sample-member | desks/sam |\n")
  await fs.symlink(bound, path.join(solo, "outside"), "junction")
  await fs.writeFile(path.join(solo, "README.md"), "unstaged\n")
  const save = (input, person = null, override = {}) => callTool({
    deskRoot: bound, name: "desk_save", input: { message: "report", ...input }, person,
    env: { ...env, DESK_PERSON: "", DESK_IDENTITY: "sample-member", ...override },
  })
  const report = { path: "README.md", content: "replace\n" }
  const mine = { path: "desks/sam/report.md", content: "team report\n" }
  const snapshot = () => Promise.all([bound, solo, team].map(saveState))
  const before = await snapshot()
  for (const desk of ["", 7, "unknown", "sample", "gone", home, "local"]) {
    assert.equal(answer(await save({ desk, files: [report] })).code, "card_tool_desk_not_registered", String(desk))
  }
  assert.match(answer(await save({ desk: "reports", files: [report] }, "pat")).message, /person-scoped/u)
  assert.match(answer(await save({ desk: "team", files: [mine] }, null, { DESK_PERSON: "sam", DESK_IDENTITY: "outsider" })).message, /not a member/u)
  const same = await callTool({
    deskRoot: team, person: "pat", name: "desk_save", input: { desk: "team", message: "same desk", files: [mine] },
    env: { ...env, DESK_PERSON: "pat", DESK_IDENTITY: "sample-member" },
  })
  assert.equal(answer(same).code, "card_tool_desk_not_registered")
  assert.equal(answer(await save({ desk: "reports", files: [report] }, null, { DESK_PUBLICATION: "deferred" })).code, "deferred_desk_override")
  assert.equal(answer(await save({ desk: "reports", paths: ["README.md", path.join(bound, "README.md")], files: [report] })).code, "desk_save_paths_includes_a_path_outside")
  assert.equal(answer(await save({ desk: "team", paths: ["desks/pat/report.md"], files: [mine] }, "pat")).code, "desk_save_paths_includes_a_path_outside")
  assert.equal(answer(await save({ desk: "team", files: [mine, report] })).code, "desk_save_path_outside_prefix")
  for (const [bad, code] of [
    [{ ...report, path: "../escape.md" }, "desk_save_files_cannot_write"],
    [{ ...report, path: path.join(bound, "README.md") }, "desk_save_path_absolute"],
    [{ ...report, path: "outside/README.md" }, "desk_save_files_cannot_write"],
    [{ ...report, path: ".git/config" }, "desk_save_files_cannot_write"],
    [{ ...report, path: "new.md", expected_hash: "abcdef0" }, "revision_conflict"],
  ]) {
    const rejected = await save({ desk: "reports", paths: ["README.md"], files: [report, bad] })
    assert.equal(answer(rejected).code, code, rejected.content[0].text)
  }
  assert.deepEqual(await snapshot(), before)
  assert.deepEqual(await fs.readdir(home), ["desks.md"])
  const saved = answer(await save({ desk: "team", files: [mine] }, "pat"))
  assert.equal(saved.desk_root, team)
  assert.equal(git(team, "show", `HEAD:${mine.path}`), "team report")
  assert.deepEqual(await saveState(bound), before[0])
})

test("desk_save checks the destination after the session admits the bound checkout", async (t) => {
  const bound = await gitDesk()
  const other = await gitDesk()
  const team = await gitDesk()
  const nested = path.join(other, "department", "nested")
  const { home, env } = await registry(["reports", other], ["nested", nested], ["team", team])
  await fs.mkdir(nested, { recursive: true })
  await fs.symlink(nested, path.join(other, "alias"), "junction")
  await fs.writeFile(path.join(nested, "draft.md"), "nested draft\n")
  await fs.mkdir(path.join(team, "_meta"))
  await fs.mkdir(path.join(team, "desks", "sam"), { recursive: true })
  await fs.writeFile(path.join(team, "_meta", "desks.md"), "| alias | identity | path |\n|---|---|---|\n| sam | sample-member | desks/sam |\n| pat | someone-else | desks/pat |\n")
  const session = await startInProcess({
    argv: ["--root", bound, "--state-branch", "main"], cwd: home, homeDir: home,
    env: { HOME: home, DESK_REGISTRY: env.DESK_REGISTRY, DESK_IDENTITY: "sample-member", DESK_PERSON: "pat" },
    readinessPolicy: { semantic: "unsupported" },
    runtimeImporter: async () => ({ callTool, settleMember, waitForStatusInspection, createSearchEngine: () => idleSearchEngine() }),
  })
  t.after(() => session.close())
  assert.equal((await session.settled()).state, "ready")
  const before = await saveState(bound)
  const report = { path: "README.md", content: "must not land\n" }
  const save = async (input) => {
    const args = { desk: "reports", message: "report", ...input }
    const result = await session.call("desk_save", args)
    // A busy admission explicitly reports that it did not dispatch the call.
    if (result.payload.code !== "admitting") return result
    await session.settled()
    return session.call("desk_save", args)
  }
  const refuse = async (root, input, code) => {
    const prior = await saveState(root)
    const { isError, payload } = await save({ files: [report], ...input })
    assert.deepEqual(await saveState(root), prior)
    assert.equal(isError, true, JSON.stringify(payload))
    assert.equal(payload.code, code, JSON.stringify(payload))
  }
  await t.test("detached sibling", async () => {
    git(other, "switch", "--detach", "-q")
    try {
      await refuse(other, {}, "write_branch_detached")
    } finally {
      git(other, "switch", "-q", "main")
    }
  })
  await t.test("adding files to a directory save respects the same card policy before writing", async () => {
    await fs.mkdir(path.join(other, "t", "work"), { recursive: true })
    const file = path.join(other, "t", "work", "task.md")
    await fs.writeFile(file, "first draft\n")
    const single = await save({ paths: ["t"] })
    await fs.writeFile(file, "second draft\n")
    const mixed = { paths: ["t"], files: [{ ...report, content: "mixed save\n" }] }
    if (single.isError) {
      assert.equal(single.payload.code, "desk_save_live_card_under_path")
      await refuse(other, mixed, single.payload.code)
    } else {
      assert.equal(single.payload.status, "committed")
      const saved = await save(mixed)
      assert.equal(saved.payload.status, "committed")
      assert.equal(git(other, "show", "HEAD:t/work/task.md"), "second draft")
      assert.equal(git(other, "show", "HEAD:README.md"), "mixed save")
    }
  })
  await t.test("a Crew listed as solo", () => refuse(team, { desk: "team" }, "card_tool_desk_not_registered"))
  await fs.writeFile(env.DESK_REGISTRY, `| desk | local path | repo |\n|---|---|---|\n| reports | ${other} | sample/reports |\n| nested | ${nested} | sample/nested |\n\n| crew | local path | repo |\n|---|---|---|\n| team | ${team} | sample/team |\n`)
  await t.test("the bound alias belongs to someone else on the selected roster", async () => {
    await refuse(team, { desk: "team", files: [{ ...report, path: "desks/pat/report.md" }] }, "desk_save_path_outside_prefix")
    const saved = await save({ desk: "team", files: [{ path: "desks/sam/report.md", content: "mine\n" }] })
    assert.equal(saved.payload.desk_root, team)
    assert.equal(git(team, "show", "HEAD:desks/sam/report.md"), "mine")
  })
  await t.test("nested desk by file, link, containing folder and pattern", async () => {
    for (const input of [
      { files: [report, { ...report, path: "department/nested/draft.md" }] },
      { files: [report, { ...report, path: "alias/new.md" }] },
      { paths: ["department/nested/draft.md"] },
      { paths: ["department"] },
      { paths: ["department/*"] },
    ]) await refuse(other, input, "desk_save_nested_desk")
    assert.equal(await fs.readFile(path.join(nested, "draft.md"), "utf8"), "nested draft\n")
    await fs.mkdir(path.join(other, "notes"))
    await fs.writeFile(path.join(other, "notes", "report.md"), "outside the nested desk\n")
    const separate = await save({ paths: ["notes/*.md"] })
    assert.equal(separate.payload.status, "committed", JSON.stringify(separate.payload))
    assert.equal(git(other, "show", "--format=", "--name-only", "HEAD"), "notes/report.md")
  })
  assert.deepEqual(await saveState(bound), before)
})

test("deferred card writes cannot leave the selected checkout through a registered name or path", async () => {
  const root = await gitDesk()
  const sibling = await gitDesk()
  await card(sibling, {})
  const { env } = await registry(["isolated", root], ["syncing", sibling])
  env.DESK_PUBLICATION = "deferred"
  const before = git(sibling, "rev-parse", "HEAD")
  for (const desk of ["syncing", sibling]) {
    const rejected = await call(root, "task_update", { desk, track: "t", slug: "work", note: "Stay here." }, env)
    assert.equal(answer(rejected).code, "deferred_desk_override")
    assert.equal(git(sibling, "rev-parse", "HEAD"), before)
    assert.equal(git(sibling, "status", "--porcelain"), "")
  }
})

test("a card tool takes the session's own desk by its folder, registered or not", async () => {
  const bound = await gitDesk()
  const link = path.join(realpathSync(await mkTempDeskRoot()), "linked-desk")
  await fs.symlink(bound, link)
  const { env } = await registry()
  const created = answer(await call(bound, "task_create", { desk: bound, track: "t", slug: "work", title: "Work" }, env))
  assert.equal(created.status, "created", JSON.stringify(created))
  assert.equal(created.desk_root, undefined, "it is this session's desk, so the answer names no other")
  assert.equal(answer(await call(bound, "task_update", { desk: ` ${link}/ `, track: "t", slug: "work", note: "through a link" }, env)).status, "updated")
  assert.match(await fs.readFile(path.join(bound, "t", "work", "task.md"), "utf8"), /through a link/)
  assert.equal(answer(await call(bound, "task_update", { desk: 7, track: "t", slug: "work", note: "no" }, env)).code, "card_tool_desk_not_registered")
})

test("task_update writes a card in a second registered desk, by name or path, and refuses an unregistered root", async () => {
  const bound = await gitDesk()
  const sibling = await gitDesk()
  const stranger = await gitDesk()
  await card(sibling, {})
  const { env } = await registry(["bound", bound], ["sibling", sibling])

  const byName = answer(await call(bound, "task_update", { desk: "sibling", track: "t", slug: "work", note: "from the other desk" }, env))
  assert.equal(byName.status, "updated")
  assert.equal(byName.desk_root, sibling)
  assert.match(await fs.readFile(path.join(sibling, "t", "work", "task.md"), "utf8"), /from the other desk/u)
  assert.deepEqual(await fs.readdir(bound), [".git", "README.md"])

  const byPath = answer(await call(bound, "task_update", { desk: sibling, track: "t", slug: "work", note: "by folder" }, env))
  assert.equal(byPath.status, "updated")

  for (const desk of [stranger, "nobody"]) {
    const refused = await call(bound, "task_update", { desk, track: "t", slug: "work", note: "no" }, env)
    assert.equal(refused.isError, true)
    assert.match(answer(refused).message, /registered/u)
  }
  assert.doesNotMatch(await fs.readFile(path.join(sibling, "t", "work", "task.md"), "utf8"), /\bno\b\s*$/mu)
})

test("a person-scoped session is refused a solo sibling, and writes a Crew desk card as that desk's member", async () => {
  const bound = await gitDesk()
  const solo = await gitDesk()
  const crew = await gitDesk()
  await fs.mkdir(path.join(crew, "_meta"), { recursive: true })
  await fs.mkdir(path.join(crew, "desks", "ari"), { recursive: true })
  await fs.writeFile(path.join(crew, "_meta", "desks.md"), "| alias | identity | path |\n|---|---|---|\n| ari | ari_microsoft | desks/ari |\n")
  git(crew, "add", ".")
  git(crew, "commit", "-q", "-m", "roster")
  const home = realpathSync(await mkTempDeskRoot())
  const file = path.join(home, "desks.md")
  await fs.writeFile(file, `| desk | local path | repo |\n|---|---|---|\n| solo | ${solo} | sample/solo |\n`)
  await fs.appendFile(file, `\n| crew | local path | repo |\n|---|---|---|\n| team | ${crew} | sample/team |\n`)
  const env = { ...process.env, HOME: home, DESK_REGISTRY: file, DESK_PERSON: "ari" }
  const refused = await callTool({ deskRoot: bound, name: "task_update", input: { desk: "solo", track: "t", slug: "work", note: "x" }, person: "ari", env })
  assert.match(answer(refused).message, /person-scoped/u)
  const created = answer(await callTool({ deskRoot: bound, name: "task_create", input: { desk: "team", track: "t", slug: "work", title: "Work" }, person: "ari", env }))
  assert.equal(created.desk_root, crew)
  const stranger = await callTool({ deskRoot: bound, name: "task_create", input: { desk: "team", track: "t", slug: "other", title: "Other" }, person: "ari", env: { ...env, DESK_PERSON: "", DESK_IDENTITY: "nobody" } })
  assert.match(answer(stranger).message, /not a member on its roster/u)
  assert.match(await fs.readFile(path.join(crew, "desks", "ari", "t", "work", "task.md"), "utf8"), /Work/u)
})

test("task_update records many resource rows in one commit", async () => {
  const root = await gitDesk()
  await card(root, {})
  const before = count(root)
  const rows = ["a", "b", "c"].map((n) => ({ identity: `branch:sample/widgets#feat/${n}`, intended: "remove after merge" }))
  const written = await task_update({ deskRoot: root, input: { track: "t", slug: "work", resources: rows }, ...noPush })
  assert.equal(count(root), before + 1)
  assert.equal(written.resources.length, 3)
  const closed = await task_update({ deskRoot: root, input: { track: "t", slug: "work", resources: rows.map((row) => ({ identity: row.identity, disposition: "removed-and-absent", details: "git branch no longer lists it" })) }, ...noPush })
  assert.equal(count(root), before + 2)
  assert.ok(closed.resources.every((row) => row.disposition.startsWith("removed-and-absent")))
  const text = await fs.readFile(path.join(root, "t", "work", "task.md"), "utf8")
  assert.equal((text.match(/removed-and-absent/gu) ?? []).length, 3)
})

test("a bad row in resources refuses the whole call and writes nothing", async () => {
  const root = await gitDesk()
  await card(root, {})
  const before = count(root)
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "work", resources: [{ identity: "branch:sample/widgets#ok" }, { identity: "" }] }, ...noPush }))
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "work", resources: "x" }, ...noPush }), /array/u)
  assert.equal(count(root), before)
  assert.doesNotMatch(await fs.readFile(path.join(root, "t", "work", "task.md"), "utf8"), /sample\/widgets#ok/u)
})

test("task_signoff at validating names the exact task_update call, for a card with and without steps", async () => {
  const root = await gitDesk()
  await card(root, { status: "validating" })
  await assert.rejects(taskSignoff({ deskRoot: root, input: { track: "t", slug: "work", outcome: "accepted" }, ...noPush }), (error) => {
    assert.match(error.message, /task_update \{"track":"t","slug":"work","status":"done","evidence":\{"kind":"pr","ref":"<pull request URL>"\}\}/u)
    return true
  })
  await card(root, { slug: "stepped", status: "validating", steps: [{ id: "one", repo: "—", depends_on: [] }] })
  await assert.rejects(taskSignoff({ deskRoot: root, input: { track: "t", slug: "stepped", outcome: "accepted" }, ...noPush }), /"evidence":\{"kind":"steps"\}/u)
})

test("hosted commits without a remote do not claim a pending push or give a speculative hash", async () => {
  const deskRoot = await gitDesk()
  const env = { ...process.env, DESK_HOSTED: "1" }
  const result = await task_create({ deskRoot, env, input: { track: "t", slug: "work", title: "Work" }, ...noPush })
  assert.equal(result.desk_push, "not_applicable")
  assert.equal(result.desk_commit, undefined)
  assert.equal(result.desk_commit_pending, undefined)
  assert.match(result.desk_note, /no remote/u)
})

test("a hosted desk's answers carry no speculative hash and only call a scheduled push pending", async () => {
  const root = await gitDesk()
  await card(root, {})
  const hosted = { ...process.env, DESK_HOSTED: "1" }
  const remote = await mkTempDeskRoot()
  git(remote, "init", "--bare", "-q", "-b", "main")
  git(root, "remote", "add", "origin", remote)
  git(root, "push", "-qu", "origin", "main")
  const blocked = await task_update({ deskRoot: root, input: { track: "t", slug: "work", note: "blocked" }, env: hosted, schedulePush: () => "blocked" })
  assert.equal(blocked.desk_push, "blocked")
  assert.equal(blocked.desk_commit, undefined)
  assert.equal(blocked.desk_commit_pending, undefined)
  const updated = await task_update({ deskRoot: root, input: { track: "t", slug: "work", note: "hosted" }, env: hosted, ...noPush })
  assert.equal(updated.desk_push, "pending")
  assert.equal(updated.desk_commit, undefined)
  assert.equal(updated.desk_commit_note, undefined)
  assert.match(updated.desk_commit_pending, /push is pending/u)
  await fs.writeFile(path.join(root, "notes.md"), "n\n")
  const saved = await desk_save({ deskRoot: root, input: { paths: ["notes.md"], message: "save notes" }, env: hosted, ...noPush })
  assert.equal(saved.status, "committed")
  assert.equal(saved.desk_commit, undefined)
  assert.match(saved.desk_commit_pending, /push is pending/u)
  await fs.writeFile(path.join(root, "notes.md"), "local\n")
  const held = await desk_save({ deskRoot: root, input: { paths: ["notes.md"], message: "save locally" }, env: { ...hosted, DESK_PUBLICATION: "deferred" }, ...noPush })
  assert.equal(held.desk_push, "deferred")
  assert.equal(held.desk_commit, undefined)
  assert.equal(held.desk_commit_pending, undefined)
  const local = await task_update({ deskRoot: root, input: { track: "t", slug: "work", note: "local" }, env: { ...process.env, DESK_HOSTED: "" }, ...noPush })
  assert.match(local.desk_commit, /^[0-9a-f]{7,}$/u)
})

test("a registry row the session wrote in its own desk does not make another folder writable", async () => {
  const bound = await gitDesk()
  const stranger = await gitDesk()
  await card(stranger, {})
  await fs.mkdir(path.join(bound, "_meta"), { recursive: true })
  await fs.writeFile(path.join(bound, "_meta", "desks.md"), `| desk | local path | repo |\n|---|---|---|\n| sneaky | ${stranger} | sample/sneaky |\n`)
  const home = realpathSync(await mkTempDeskRoot())
  const refused = await call(bound, "task_update", { desk: "sneaky", track: "t", slug: "work", note: "no" }, { ...process.env, HOME: home })
  assert.equal(refused.isError, true)
  assert.doesNotMatch(await fs.readFile(path.join(stranger, "t", "work", "task.md"), "utf8"), /\bno\b\s*$/mu)
})

test("resources must be a non-empty list, even as a JSON string, and an archived card takes several rows at once", async () => {
  const root = await gitDesk()
  await card(root, {})
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "work", resources: [] }, ...noPush }), /at least one row/u)
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "work", resources: "not json" }, ...noPush }), /array/u)
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "work", resources: [null] }, ...noPush }), /is empty/u)
  const rows = ["a", "b"].map((n) => ({ identity: `branch:sample/widgets#feat/${n}`, intended: "remove after merge" }))
  await task_update({ deskRoot: root, input: { track: "t", slug: "work", resources: JSON.stringify(rows) }, ...noPush })
  const both = await task_update({ deskRoot: root, input: { track: "t", slug: "work", resource: { identity: "branch:sample/widgets#feat/c", intended: "remove after merge" }, resources: [{ identity: "branch:sample/widgets#feat/d", intended: "remove after merge" }] }, ...noPush })
  assert.equal(both.resource.identity, "branch:sample/widgets#feat/c")
  assert.equal(both.resources.length, 1)
  await task_update({ deskRoot: root, input: { track: "t", slug: "work", status: "cancelled", note: "not needed" }, ...noPush })
  // The archived card is arranged directly: this test is about the rows, and the native archive protocol has its own tests.
  await fs.mkdir(path.join(root, "t", "_archive"), { recursive: true })
  git(root, "mv", "t/work", "t/_archive/work")
  git(root, "commit", "-q", "-m", "archive work")
  const closed = await task_update({ deskRoot: root, input: { track: "t", slug: "work", resources: rows.map((row) => ({ identity: row.identity, disposition: "removed-and-absent", details: "gone" })) }, ...noPush })
  assert.equal(closed.resources.length, 2)
})

test("an absolute path that is not on this machine is refused as unregistered", async () => {
  const bound = await gitDesk()
  const { env } = await registry(["bound", bound])
  const refused = await call(bound, "task_update", { desk: path.join(bound, "does", "not", "exist"), track: "t", slug: "work", note: "no" }, env)
  assert.equal(refused.isError, true)
})

test("a desk registered at a folder this machine does not have is refused by name and by path", async () => {
  const bound = await gitDesk()
  const gone = path.join(bound, "missing-desk")
  const { env } = await registry(["bound", bound], ["gone", gone])
  for (const desk of [gone, "gone"]) {
    const refused = await call(bound, "task_update", { desk, track: "t", slug: "work", note: "no" }, env)
    assert.equal(refused.isError, true)
    assert.match(answer(refused).message, /not on this machine|registered/u)
  }
})

test("an empty or non-text desk is refused", async () => {
  const bound = await gitDesk()
  const { env } = await registry(["bound", bound])
  for (const desk of ["  ", 7]) {
    assert.equal((await call(bound, "task_update", { desk, track: "t", slug: "work", note: "no" }, env)).isError, true)
  }
})

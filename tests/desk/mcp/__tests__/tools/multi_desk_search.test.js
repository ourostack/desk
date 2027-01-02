import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import path from "node:path"
import childProcess, { execFileSync } from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import { mkTempDeskRoot, writeFile } from "./_search_helpers.js"
import { desk_recall, desk_search } from "../../../../../plugins/desk/mcp/src/tools/search.js"
import * as runtime from "../../../../../plugins/desk/mcp/src/server.js"
import { TOOL_DESCRIPTIONS } from "../../../../../plugins/desk/mcp/src/tool-names.js"
import { readDesks } from "../../../../../plugins/desk/mcp/src/desk/read-desks.js"
import { readFiles, searchFiles } from "../../../../../plugins/desk/mcp/src/search/read-files.js"
import { startInProcess } from "../runtime/_in_process_desk.js"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { readGitTimestampContextAsync } from "../../../../../plugins/desk/mcp/src/desk/freshness.js"
import { verifyRecall } from "../../../../../scripts/eval-desk-recall.mjs"
import { crew as divergentCrew, git, save, shared, write } from "../runtime/_crew_sync_fixtures.js"

const registry = `| desk | local path | repo |
|---|---|---|
| studio | ~/here | example/one |
| field | ~/there | example/two |
| away | ~/offline | example/three |
`
const crew = `
| crew | local path | repo |
|---|---|---|
| team | ~/team | example/team |
`
const roster = `| alias | identity |
|---|---|
| red | first-example |
| blue | second-example |
`

async function machine(rows = registry) {
  const home = await mkTempDeskRoot()
  await writeFile(home, ".config/desk/registry-path", "~/registry.md\n")
  await writeFile(home, "registry.md", rows)
  await writeFile(home, "here/road/plan/task.md", "---\nupdated: 2026-01-01\n---\nSlate")
  await writeFile(home, "there/road/plan/task.md", "---\nupdated: 2026-02-01\n---\nSlate. Choose cinnabar for the west gate.")
  return { deskRoot: path.join(home, "here"), env: { HOME: home, DESK_IDENTITY: "first-example" } }
}

const sources = result => result.results.map(hit => `${hit.desk}:${hit.path}`).sort()

test("search and recall find both versions of a divergent Crew note without reviving stale text or crossing member boundaries (#4812)", async () => {
  const { root, peer, read } = await divergentCrew({ seed: ["_shared/gone.md"] })
  const head = save(root, shared, "Marigold local decision")
  write(root, "_shared/draft.md", "Marigold unfinished")
  write(root, "_shared/temporary.md", "Marigold new draft\r\n")
  write(root, ".gitignore", "local-ignore.md\n")
  git(peer, "rm", "-q", "_shared/gone.md")
  for (const file of ["_shared/remote.md", "_shared/local-ignore.md", "_shared/folder/omit.md", "desks/blue/work/plan/task.md", "_shared/private/hidden.md"]) {
    write(peer, file, `Marigold ${file}`)
  }
  write(peer, "_shared/folder/.gitignore", "omit.md\n")
  write(peer, "_shared/link.md", "Marigold link")
  write(peer, shared, "Marigold published decision")
  git(peer, "add", "-f", ".")
  const link = git(peer, "hash-object", "_shared/link.md")
  git(peer, "update-index", "--cacheinfo", `120000,${link},_shared/link.md`)
  git(peer, "commit", "-qm", "Publish the decision")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const fetched = git(root, "rev-parse", "origin/main")
  const team = { name: "team", path: root, person: "red", fetched: { head, target: fetched } }
  const before = git(root, "status", "--porcelain")
  for (const [name, key] of [["desk_search", "query"], ["desk_recall", "topic"]]) {
    const page = await read(name, { [key]: "Marigold" })
    assert.deepEqual(sources(page), ["team:_shared/draft.md", "team:_shared/remote.md", `team:${shared}`, `team:${shared}`, "team:_shared/temporary.md"])
    assert.deepEqual(page.results.filter(hit => hit.path === shared).map(hit => [hit.source, hit.snippet]).sort(), [
      ["local", "Marigold local decision"], ["origin/main", "Marigold published decision"],
    ])
    assert.ok(page.note.includes(fetched) && page.note.includes(head), page.note)
    assert.deepEqual(page.desks_searched, ["studio", "team"])
    const miss = await read(name, { [key]: "Original", desks: ["team"] })
    assert.deepEqual(miss.results, [])
    assert.ok(miss.note.includes(fetched))
  }
  const file = await read("desk_search", { path: "_shared/remote.md", desks: ["team"] })
  assert.equal(file.content, "Marigold _shared/remote.md")
  assert.equal(file.source, "origin/main")
  assert.equal(file.hash, undefined)
  assert.equal(file.last_change.by, "Test")
  const [listing] = await readFiles([team], { kind: "timeline", filters: { kind: "shared" } })
  assert.deepEqual(listing.result.results.map(hit => hit.path).sort(), ["_shared/remote.md", shared])
  assert.deepEqual(listing.changes.results.map(hit => hit.path).sort(), ["_shared/draft.md", shared, "_shared/temporary.md"].sort())
  const [excluded] = await readFiles([team], { kind: "file", file: "_shared/folder/omit.md" })
  assert.equal(excluded.file, undefined)
  assert.ok(!excluded.target.fetchedFailed)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), before)
  assert.equal(await fs.readFile(path.join(root, shared), "utf8"), "Marigold local decision")

  save(peer, "_meta/desks.md", roster)
  git(root, "fetch", "-q", peer, "main:refs/remotes/origin/main")
  const changed = await read("desk_recall", { topic: "Marigold", desks: ["team"] })
  assert.match(changed.note, /only the local files/u)
  assert.ok(changed.note.includes(head))
  assert.equal(changed.results[0].source, "local")
  assert.doesNotMatch(JSON.stringify(changed.results), /published|remote\.md/u)
  assert.equal((await read("desk_search", { path: shared, desks: ["team"] })).content, "Marigold local decision")
  const [refused] = await readFiles([{ ...team, fetched: { head, target: git(peer, "rev-parse", "HEAD") } }], { kind: "file", file: shared })
  assert.equal(refused.target.fetchedFailed, true)
  assert.equal(refused.file, undefined)
})

test("unreadable fetched blobs and linked exclude files are reported instead of silently dropping matches", async t => {
  const fixture = await machine()
  const root = path.join(fixture.env.HOME, "there")
  git(root, "init", "-qb", "main")
  const head = save(root, "road/plan/task.md", "Jasmine local")
  const target = save(root, "road/remote/task.md", "Jasmine remote")
  const oid = git(root, "rev-parse", `${target}:road/remote/task.md`)
  git(root, "update-index", "--add", "--cacheinfo", `120000,${oid},.gitignore`)
  git(root, "commit", "-qm", "Link ignore rules")
  const linked = git(root, "rev-parse", "HEAD")
  git(root, "switch", "-qc", "local", head)
  const [, field] = readDesks(fixture).targets
  const check = async commit => {
    const [page] = await readFiles([{ ...field, fetched: { head, target: commit } }], { kind: "lexical", query: "Jasmine" })
    assert.equal(page.target.fetchedFailed, true)
    assert.deepEqual(page.result.results.map(hit => hit.snippet), ["Jasmine local"])
  }
  await check(linked)
  await fs.rename(path.join(root, ".git/objects", oid.slice(0, 2), oid.slice(2)), path.join(root, "missing"))
  await check(target)
  const stat = fs.lstat
  t.mock.method(fs, "lstat", async (file, ...args) => {
    if (file === path.join(root, "road/plan/task.md")) throw new Error("Local file disappeared")
    return stat(file, ...args)
  })
  const [skipped] = await readFiles([{ ...field, fetched: { head, target } }], { kind: "lexical", query: "Jasmine" })
  assert.equal(skipped.desk, "field")
  assert.match(skipped.reason, /readable/u)
})

test("registered solo desks use fetched main and local work before and after the current index starts (#4812)", async t => {
  const fixture = await machine()
  const root = path.join(fixture.env.HOME, "there")
  git(root, "init", "-qb", "main", "--object-format=sha256")
  const unborn = await desk_search({ ...fixture, input: { query: "cinnabar", desks: ["field"] } })
  assert.deepEqual(sources(unborn), ["field:road/plan/task.md"])
  assert.equal(unborn.results[0].source, undefined)
  git(root, "add", ".")
  git(root, "commit", "-qm", "Original plan")
  const peer = path.join(fixture.env.HOME, "peer")
  git(root, "clone", "-q", ".", peer)
  git(root, "remote", "add", "origin", peer)
  const head = save(root, "road/local/task.md", "Topaz local")
  save(peer, "road/plan/task.md", "Topaz remote")
  const fetched = save(peer, "_archive/past/task.md", "Topaz archived")
  git(root, "fetch", "-q")
  const search = runtime.createSearchEngine({ deskRoot: root, semantic: "unsupported", watch: () => ({ close() {} }) })
  t.after(() => search.close())
  for (const context of [fixture, { ...fixture, deskRoot: root }, { ...fixture, deskRoot: root, search }]) {
    if (context.search) {
      search.warm()
      await search.settled()
    }
    for (const [tool, key] of [[desk_search, "query"], [desk_recall, "topic"]]) {
      const result = await tool({ ...context, input: { [key]: "Topaz", scope: "active", desks: ["field"] } })
      assert.deepEqual(sources(result), ["field:road/local/task.md", "field:road/plan/task.md"])
      assert.ok(result.note.includes(head) && result.note.includes(fetched))
    }
  }
  const read = input => desk_search({ ...fixture, input: { ...input, desks: ["field"] } })
  assert.deepEqual((await read({ query: "cinnabar" })).results, [])
  const newest = await read({ newest: true, scope: "archived", filters: { kind: "task" }, limit: 1 })
  assert.deepEqual(sources(newest), ["field:_archive/past/task.md"])
  assert.equal(Date.parse(newest.results[0].updated_at), Date.parse(git(peer, "log", "-1", "--format=%aI")))
  const [, field] = readDesks(fixture).targets
  const pinned = target => readFiles([{ ...field, fetched: { head, target } }], { kind: "recall", topic: "Topaz" })
  const [page] = await pinned(fetched)
  assert.deepEqual(page.result.results.map(hit => hit.snippet).sort(), ["Topaz archived", "Topaz remote"])
  assert.equal(page.changes.results[0].snippet, "Topaz local")
  save(peer, "_meta/desks.md", roster)
  git(root, "fetch", "-q")
  const changed = await read({ query: "Topaz" })
  assert.match(changed.note, /only the local files/u)
  assert.ok(changed.note.includes(head))
  assert.equal(changed.results[0].source, "local")
  assert.deepEqual(sources(changed), ["field:road/local/task.md"])
  assert.equal((await pinned(git(peer, "rev-parse", "HEAD")))[0].target.fetchedFailed, true)
})

test("the fetched date window includes old files and a history failure still returns their matches", async t => {
  const fixture = await machine()
  const root = path.join(fixture.env.HOME, "there")
  git(root, "init", "-qb", "main")
  const base = save(root, "road/plan/task.md", "Original")
  const commits = Array.from({ length: 1002 }, (_, index) => {
    const path = index ? "updates/stamp.md" : "notes/old.md"
    const text = index ? String(index) : "Peony"
    return `commit refs/remotes/origin/main\ncommitter Test <test@example.invalid> ${1609459200 + index} +0000\ndata 4\nNote\n${index ? "" : `from ${base}\n`}M 100644 inline ${path}\ndata ${text.length}\n${text}\n\n`
  })
  execFileSync("git", ["-C", root, "fast-import", "--quiet"], { input: commits.join("") })
  const page = await desk_search({ ...fixture, input: { desks: ["field"], query: "Peony", newest: true, filters: { since: "2021-01-01", until: "2021-01-02" } } })
  assert.equal(page.results[0]?.updated_at, "2021-01-01T00:00:00.000Z")
  const [, field] = readDesks(fixture).targets
  const target = git(root, "rev-parse", "origin/main")
  const run = childProcess.execFile
  const overflowing = t.mock.method(childProcess, "execFile", (cmd, args, options, done) => {
    if (args.includes("log")) return done(Object.assign(new Error("History exceeds buffer"), { code: "ENOBUFS" }))
    return run(cmd, args, options, done)
  })
  syncBuiltinESMExports()
  try {
    const [result] = await readFiles([{ ...field, fetched: { head: base, target } }], { kind: "recall", topic: "Peony" })
    assert.equal(result.result.results[0]?.snippet, "Peony")
    assert.match(result.target.dateWarning, /date filters/u)
  } finally {
    overflowing.mock.restore()
    syncBuiltinESMExports()
  }
})

test("a linked or detached desk keeps its archived local warning and ranks the complete fetched answer first", async () => {
  const fixture = await machine()
  const root = path.join(fixture.env.HOME, "there")
  const folder = "road/_archive/decision"
  const plan = `${folder}/planning.md`
  git(root, "init", "-qb", "main")
  write(root, `${folder}/task.md`, "---\nstatus: cancelled\npause_at_cancellation:\n  operator_words: Wait\n---\n")
  write(root, `${folder}/log.md`, "Check the decision")
  write(root, plan, "Original")
  git(root, "add", ".")
  git(root, "commit", "-qm", "Archive cancelled plan")
  const base = git(root, "rev-parse", "HEAD")
  const local = save(root, plan, "Orchids local")
  git(root, "switch", "-qc", "published", base)
  for (let i = 0; i < 12; i++) write(root, `road/task-${i}/task.md`, "marble ".repeat(i + 1))
  write(root, "road/answer/task.md", `marble garden ${"dust ".repeat(300)}`)
  git(root, "add", ".")
  git(root, "commit", "-qm", "Published answer")
  const main = git(root, "rev-parse", "HEAD")
  git(root, "update-ref", "refs/remotes/origin/main", main)
  git(root, "switch", "-q", "--detach", local)
  const linked = path.join(fixture.env.HOME, "copy")
  git(root, "worktree", "add", "-q", linked, "main")
  const [copies] = await readFiles([{ path: root, fetched: { head: local, target: main } }], { kind: "recall", topic: "Orchids" })
  assert.equal(copies.changes.results[0].task_hold, `${folder}/task.md`)
  assert.equal(copies.changes.results[0].task_log, `${folder}/log.md`)
  for (const deskRoot of [root, linked]) {
    const context = { ...fixture, deskRoot, statusContext: { root: { worktree: { primary: root } } } }
    const read = input => desk_search({ ...context, input: { desks: "current", ...input } })
    const top = await read({ query: "marble garden", limit: 1 })
    assert.equal(top.results[0]?.path, "road/answer/task.md")
    assert.ok(top.note.includes(main))
    const recalled = await desk_recall({ ...context, input: { desks: "current", topic: "Orchids" } })
    assert.equal(recalled.results[0].task_log, `${folder}/log.md`)
    assert.equal(recalled.results[0].task_hold, `${folder}/task.md`)
    const listing = await read({ newest: true, scope: "archived" })
    assert.equal(listing.results.filter(hit => hit.source === "local").length, 1)
    assert.equal(listing.results.find(hit => hit.source === "local").task_hold, `${folder}/task.md`)
  }
})

test("tidying another registered desk never substitutes this desk's same-named card or go", async () => {
  const fixture = await machine()
  const input = { track: "road", slug: "plan", desk: "field" }
  await writeFile(fixture.deskRoot, "road/plan/log.md", 'GO from Pat: "wrong desk"')
  await writeFile(fixture.env.HOME, "there/road/plan/task.md", "---\nstatus: processing\n---\n- [ ] Irrigation\n")
  await writeFile(fixture.env.HOME, "there/road/plan/log.md", '## 2026-03-03\n\nSam: "hold irrigation"')
  const call = async (name, input) => JSON.parse((await runtime.callTool({ ...fixture, name, input })).content[0].text)
  assert.match(TOOL_DESCRIPTIONS.task_archive, /for `desk`.*desk_search.*desks:/u)
  const wrong = await call("desk_context", input)
  assert.equal(wrong.code, "desk_context_current_only")
  assert.doesNotMatch(JSON.stringify(wrong), /Pat|wrong desk/u)
  const card = await call("desk_search", { desks: [input.desk], path: "road/plan/task.md" })
  const log = await call("desk_search", { desks: [input.desk], path: "road/plan/log.md" })
  assert.equal(card.desk, input.desk)
  assert.match(card.content, /Irrigation/u)
  assert.equal(log.desk, input.desk)
  assert.match(log.content, /2026-03-03[\s\S]+Sam: "hold irrigation"/u)
  assert.equal((await call("task_archive", { ...input, outcome: "cancelled" })).status, "archived")
  assert.equal((await call("desk_search", { desks: [input.desk], path: "road/_archive/plan/log.md" })).content, log.content)
  assert.equal(await fs.readFile(path.join(fixture.deskRoot, "road/plan/log.md"), "utf8"), 'GO from Pat: "wrong desk"')
})

test("a part named only in a nested archived plan points to that member's log, without quoting it across desks", async () => {
  const fixture = await machine(registry + crew)
  const team = path.join(fixture.env.HOME, "team")
  await writeFile(team, "_meta/desks.md", roster)
  for (const member of ["red", "blue"]) {
    const folder = `desks/${member}/_archive/garden/_archive/spring-plan`
    await writeFile(team, `${folder}/task.md`, `---\nstatus: cancelled\npause_at_cancellation:\n  operator_words: "Hold off until ${member} replies."\n---\nGarden`)
    await writeFile(team, `${folder}/repo/first/planning.md`, "Part four: irrigation")
    await writeFile(team, `${folder}/log.md`, `GO from ${member}, 3 March: "the garden only"`)
  }
  const page = await desk_recall({ ...fixture, input: { topic: "irrigation" } })
  assert.deepEqual(sources(page), ["team:desks/red/_archive/garden/_archive/spring-plan/repo/first/planning.md"])
  assert.doesNotMatch(JSON.stringify(page), /blue|the garden only|Hold off until/u)
  const [hit] = page.results
  assert.equal(hit.task_log, "desks/red/_archive/garden/_archive/spring-plan/log.md")
  assert.equal(hit.task_hold, "desks/red/_archive/garden/_archive/spring-plan/task.md")
  assert.match((await desk_search({ ...fixture, input: { desks: [hit.desk], path: hit.task_hold } })).content, /Hold off until red replies/u)
  const source = await desk_search({ ...fixture, input: { desks: [hit.desk], path: hit.task_log } })
  assert.equal(source.content, 'GO from red, 3 March: "the garden only"')
  await writeFile(team, "_shared/_archive/spring-plan/task.md", "Trellis")
  await writeFile(team, "_shared/_archive/spring-plan/log.md", "Shared notes")
  const shared = await desk_recall({ ...fixture, input: { topic: "trellis" } })
  assert.equal(shared.results[0].task_log, undefined)
})

test("match coverage wins before either desk truncates a crowded page", async () => {
  const fixture = await machine()
  const sibling = path.join(fixture.env.HOME, "there")
  for (const desk of [fixture.deskRoot, sibling]) {
    for (let i = 0; i < 52; i++) {
      const word = i % 2 ? "cinnabar " : "gate "
      await writeFile(desk, `road/task-${i}/task.md`, `---\nstatus: processing\nupdated: 2026-10-01\n---\n${word.repeat(i + 1)}`)
    }
  }
  const query = "cinnabar gate"
  const complete = `---\nstatus: cancelled\nupdated: 2020-01-01\n---\n${query} ${"dust ".repeat(140)}`
  await writeFile(sibling, "road/plan/task.md", complete)
  for (const [tool, input] of [[desk_search, { query }], [desk_recall, { topic: query }]]) {
    const read = limit => tool({ ...fixture, input: { ...input, limit }, opts: { now: Date.parse("2026-10-01") } })
    const page = await read(10)
    assert.equal(page.results.length, 10)
    assert.equal(page.results[0].desk, "field")
    assert.equal(page.results[0].path, "road/plan/task.md")
    assert.deepEqual(page.results, (await read(20)).results.slice(0, 10))
    assert.deepEqual(page.results.slice(0, 1), (await read(1)).results)
  }
  await writeFile(fixture.deskRoot, "road/plan/task.md", `${"## More\n\ngate\n\n".repeat(140)}${complete}`)
  const page = await desk_search({ ...fixture, input: { query, limit: 2 } })
  assert.deepEqual(sources(page), ["field:road/plan/task.md", "studio:road/plan/task.md"])
  assert.ok(page.results.every(row => row.matched_terms === 2))
})

test("another desk that is slow to read does not hold up this desk's answer, which names it", async () => {
  const fixture = await machine()
  for (const tool of [desk_search, desk_recall]) {
    const input = { query: "slate", topic: "slate" }
    const result = await tool({ ...fixture, input, othersWithinMs: 0 })
    assert.deepEqual(sources(result), ["studio:road/plan/task.md"])
    assert.deepEqual(result.desks_searched, ["studio"])
    assert.match(result.note, /Not read in time: field;/u)
    assert.match(result.skipped_desks.find(({ desk }) => desk === "field").reason, /desks: \["field"\]/u)
    const alone = await tool({ ...fixture, input: { ...input, desks: ["field"] }, othersWithinMs: 0 })
    assert.deepEqual(sources(alone), ["field:road/plan/task.md"])
    const waited = await tool({ ...fixture, input: { ...input, desks: ["field"] }, othersWithinMs: 0, statusContext: { waitedMs: 44_000 } })
    assert.match(waited.note, /Not read in time: field;/u, "after a long wait for a start, an answer comes before the host gives up")
  }
  // A failure of this desk's own search ends the reading of the others.
  const failed = { lexical: async () => { throw new Error("broken") } }
  await assert.rejects(desk_search({ ...fixture, input: { query: "slate" }, queryRouter: failed }), /broken/u)
})

test("an exact task folder outranks word hits even when the registered desk runs out of time (#4943)", async () => {
  const fixture = await machine()
  const query = "slate-gate"
  const card = "road/_archive/slate-gate/task.md"
  await writeFile(fixture.deskRoot, "road/plan/task.md", "---\nupdated: 2026-01-01\n---\nSlate for the gate")
  await writeFile(fixture.env.HOME, `there/${card}`, "---\nstatus: cancelled\nupdated: 2026-05-01\npause_at_cancellation:\n  operator_words: Wait\n---\nRepair the entrance")
  await writeFile(fixture.env.HOME, "there/road/_archive/slate-gate/log.md", "Work stopped.")
  const search = (extra = {}, othersWithinMs = 0) => desk_search({ ...fixture, input: { query, scope: "all", ...extra }, othersWithinMs })
  const partial = await search()
  assert.deepEqual(partial.results.map(hit => `${hit.desk}:${hit.path}`), [`field:${card}`, "studio:road/plan/task.md"])
  const [hit] = partial.results
  assert.equal(hit.task_slug, query)
  assert.equal(hit.kind, "task")
  assert.match(hit.snippet, /Repair the entrance/u)
  assert.equal(hit.task_log, "road/_archive/slate-gate/log.md")
  assert.equal(hit.task_hold, card)
  assert.deepEqual(partial.desks_searched, ["studio"])
  assert.match(partial.skipped_desks.find(row => row.desk === "field").reason, /desks: \["field"\]/u)
  assert.match(partial.note, /field.*skipped_desks/u)
  assert.deepEqual(sources(await search({ limit: 1 })), [`field:${card}`])
  assert.deepEqual(sources(await search({ scope: "active" })), ["studio:road/plan/task.md"])
  assert.deepEqual(sources(await search({ filters: { status: "done" } })), [])
  assert.deepEqual(sources(await search({ filters: { kind: "task", track: "road", since: "2026-05-01" } })), [`field:${card}`])
  const complete = await search({}, 20_000)
  assert.equal(complete.results[0].path, card)
  assert.equal(complete.results.filter(row => row.path === card).length, 1)
  assert.deepEqual(complete.desks_searched, ["studio", "field"])
  await writeFile(fixture.deskRoot, "road/slate-gate/task.md", "Slate gate repair")
  const here = await search({ desks: "current" })
  assert.deepEqual(here.results.map(row => row.path), ["road/slate-gate/task.md", "road/plan/task.md"])
  assert.equal(here.results[0].score_breakdown.semantic, 0)
})

test("a folder lookup checks later desks, Crew membership, archives and exclusions without walking unrelated tasks", async () => {
  const fixture = await machine(registry + crew)
  const home = fixture.env.HOME
  const query = "west-gate"
  const card = `desks/red/_archive/road/_archive/${query}/task.md`
  await writeFile(home, `there/road/${query}/task.md`, "Local repairs")
  await writeFile(home, `there/road/${query}/plan.md`, "Other document")
  await writeFile(home, `there/_planning/${query}/task.md`, "Not a track")
  await fs.mkdir(path.join(home, "there/road/plan/.gitignore"))
  await writeFile(home, "team/_meta/desks.md", roster)
  await writeFile(home, `team/${card}`, "Older west gate plans")
  await writeFile(home, `team/desks/blue/road/${query}/task.md`, "Not this member")
  await writeFile(home, `team/_shared/${query}/task.md`, "Not a personal card")
  await writeFile(home, `team/desks/red/hidden/${query}/task.md`, "Excluded")
  await writeFile(home, "team/desks/red/hidden/.gitignore", "task.md\n")
  await writeFile(home, `team/desks/red/linked/${query}/task.md`, "Linked")
  await fs.link(path.join(home, `team/desks/red/linked/${query}/task.md`), path.join(home, "copy"))
  const { targets } = readDesks(fixture)
  const [, field, team] = await readFiles(targets, { kind: "task", query, scope: "all" })
  assert.deepEqual(field.result.results.map(hit => hit.path), [`road/${query}/task.md`])
  assert.deepEqual(team.result.results.map(hit => hit.path), [card])
  const read = input => desk_search({ ...fixture, input: { query, scope: "all", ...input }, othersWithinMs: 0 })
  const partial = await read()
  assert.deepEqual(sources(partial), [`field:road/${query}/task.md`, `team:${card}`])
  assert.deepEqual(partial.skipped_desks.map(row => row.desk).sort(), ["away", "field", "team"])
  assert.deepEqual(sources(await read({ scope: "archived" })), [`team:${card}`])
  assert.deepEqual(sources(await read({ filters: { track: "road" } })), [`field:road/${query}/task.md`, `team:${card}`])
  assert.deepEqual(sources(await read({ filters: { track: "other" } })), [])
  for (const track of ["_archive", "road"]) {
    const full = await desk_search({ ...fixture, input: { query, scope: "all", desks: ["team"], filters: { track } } })
    assert.deepEqual(sources(full), track === "road" ? [`team:${card}`] : [])
  }
  assert.deepEqual(sources(await read({ desks: "current" })), [])
  assert.deepEqual(sources(await read({ newest: true })), [])
  assert.deepEqual(sources(await read({ query: "west" })), [])
})

test("only task folders get name priority, and a matching section still explains the hit", async () => {
  const fixture = await machine()
  const query = "west-gate"
  const file = `desks/${query}/task.md`
  const root = path.join(fixture.env.HOME, "there")
  await writeFile(root, file, "Introduction\n\n## Work\n\nRepair the west gate")
  await writeFile(root, `_planning/${query}/task.md`, "Sketch")
  await writeFile(root, `a/attachment/${query}/task.md`, "West gate diagram")
  const input = { query, scope: "all" }
  for (const othersWithinMs of [0, 20_000]) {
    const result = await desk_search({ ...fixture, input: { ...input, limit: 1 }, othersWithinMs })
    const [hit] = result.results
    assert.equal(hit.path, file)
    assert.equal(hit.track, "desks")
    assert.match(hit.snippet, /Repair the west gate/u)
  }
  const complete = await desk_search({ ...fixture, input })
  assert.deepEqual(sources(complete), [`field:a/attachment/${query}/task.md`, `field:${file}`, "field:road/plan/task.md"])
  for (let i = 0; i < 6; i++) await writeFile(root, `a/other-${i}/task.md`, "West gate")
  await writeFile(root, file, `West\n\n## Work\n\nRepair the west gate. ${"Dust ".repeat(100)}`)
  const crowded = await desk_search({ ...fixture, deskRoot: root, input: { ...input, limit: 1 } })
  assert.deepEqual(sources(crowded), [`field:${file}`])
  assert.match(crowded.results[0].snippet, /Repair the west gate/u)
  for (const filters of [undefined, { track: "desks" }]) {
    const current = await desk_search({ ...fixture, deskRoot: root, input: { ...input, desks: "current", limit: 1, filters } })
    assert.deepEqual(sources(current), [`field:${file}`])
    assert.match(current.results[0].snippet, /Repair the west gate/u)
  }
})

test("an exact task match on a late desk respects the fetched tree and keeps a local edit separate", async t => {
  const fixture = await machine()
  const root = path.join(fixture.env.HOME, "there")
  git(root, "init", "-qb", "main")
  const file = "road/plan/task.md"
  const head = save(root, file, "Obsolete")
  save(root, "road/plan/log.md", "Undated history")
  const target = save(root, file, "---\nupdated: 2026-02-02\n---\nPublished")
  git(root, "update-ref", "refs/remotes/origin/main", target)
  git(root, "switch", "-q", "--detach", head)
  const run = childProcess.execFile
  const history = t.mock.method(childProcess, "execFile", (cmd, args, opts, done) => {
    if (args.includes("log")) return done(Object.assign(new Error("History unavailable"), { code: "ETIMEDOUT" }))
    return run(cmd, args, opts, done)
  })
  syncBuiltinESMExports()
  try {
    const [page] = await readFiles([{ path: root, fetched: { head, target } }], { kind: "task", query: "plan" })
    assert.equal(page.result.results[0].snippet, "Published")
    assert.equal(history.mock.calls.some(call => call.arguments[1].includes("log")), false, "a dated card need not wait on history")
    const [undated] = await readFiles([{ path: root, fetched: { head, target: head } }], { kind: "task", query: "plan", filters: { since: "2020-01-01" } })
    assert.deepEqual(undated.result.results, [])
    assert.match(undated.target.dateWarning, /date filters/u)
  } finally {
    history.mock.restore()
    syncBuiltinESMExports()
  }
  const read = () => desk_search({ ...fixture, input: { query: "plan", scope: "all", desks: ["field"] }, statusContext: { waitedMs: 44_000 }, othersWithinMs: 0 })
  const result = await read()
  assert.deepEqual(result.results.map(hit => [hit.source, hit.snippet]), [["origin/main", "Published"]])
  assert.match(result.note, /origin\/main/u)
  await writeFile(root, file, "In progress")
  const updated = await read()
  assert.deepEqual(updated.results.map(hit => [hit.source, hit.snippet]), [["origin/main", "Published"], ["local", "In progress"]])
  assert.equal(updated.query, "plan")
  assert.deepEqual(updated.desks_searched, [])
})

test("newest orders matching documents before limiting, including a file with many matching sections", async () => {
  const fixture = await machine()
  for (let month = 1; month <= 5; month++) {
    const text = month === 5 ? `agate ${"dust ".repeat(120)}` : "agate ".repeat(10 - month)
    await writeFile(fixture.env.HOME, `there/road/${month}/task.md`, `---\nupdated: 2026-0${month}-01\n---\n${text}`)
  }
  await writeFile(fixture.deskRoot, "road/current/task.md", `---\nupdated: 2026-04-29\n---\n${"## Grove\nagate agate\n".repeat(10)}`)
  await writeFile(fixture.deskRoot, "road/next/task.md", "---\nupdated: 2026-04-28\n---\nagate")
  const read = async limit => (await desk_search({ ...fixture, input: { query: "agate", newest: true, limit }, opts: { now: Date.parse("2026-10-01") } })).results
  const expected = ["2026-05-01", "2026-04-29", "2026-04-28", "2026-04-01", "2026-03-01", "2026-02-01", "2026-01-01"]
  const all = await read(7)
  assert.deepEqual(all.map(hit => hit.updated_at), expected)
  for (const limit of [1, 2, 3]) assert.deepEqual(await read(limit), all.slice(0, limit))
})

test("meaning fusion keeps the complete lexical evidence ahead of partial and meaning-only results", async t => {
  const fixture = await machine()
  await writeFile(fixture.deskRoot, "road/plan/task.md", "## Intro\n\ncinnabar alone\n\n## Details\n\ncinnabar garden")
  await writeFile(fixture.deskRoot, "road/a/task.md", "cinnabar")
  await writeFile(fixture.deskRoot, "road/b/task.md", "garden")
  await writeFile(fixture.deskRoot, "road/c/task.md", "orchard")
  const search = runtime.createSearchEngine({
    deskRoot: fixture.deskRoot, linkedWorktree: true, stateDir: path.join(fixture.env.HOME, "state/search/studio"),
    loadModel: async () => ({ embed: () => new Float32Array([1, 0]), dimension: 2 }),
  })
  t.after(() => search.close())
  search.warm()
  await search.settled()
  const read = async limit => (await desk_recall({ ...fixture, search, input: { topic: "cinnabar garden", limit } })).results
  const first = await read(1)
  assert.equal(first[0].path, "road/plan/task.md")
  assert.match(first[0].snippet, /cinnabar garden/u)
  assert.deepEqual(first, (await read(10)).slice(0, 1))
})

test("many matching sections cannot crowd out other files; repeated queries see edits and ignore changes", async () => {
  const fixture = await machine()
  const root = path.join(fixture.env.HOME, "there")
  for (let i = 0; i < 12; i++) await writeFile(root, `orchard/plan/${i}.md`, "## Grove\n\napricot\n".repeat(30))
  const search = () => desk_search({ ...fixture, input: { desks: ["field"], query: "apricot" } })
  const first = await search()
  assert.equal(first.results.length, 10)
  assert.deepEqual(sources(await search()), sources(first))
  const file = path.join(root, first.results[0].path)
  const times = await fs.stat(file)
  await fs.writeFile(file, "## Grove\n\ncoconut\n".repeat(30))
  await fs.utimes(file, times.atime, times.mtime)
  assert.ok(!sources(await search()).includes(`field:${first.results[0].path}`))
  await writeFile(root, ".gitignore", "orchard/\n")
  assert.deepEqual(sources(await search()), [])
})

test("a solo desk with a track named desks stays searchable, but a Crew marker without a binding fails closed", async () => {
  const fixture = await machine()
  await writeFile(fixture.env.HOME, "there/desks/track.md", "inlay")
  await writeFile(fixture.deskRoot, "desks/track.md", "inlay")
  assert.deepEqual(sources(await desk_search({ ...fixture, input: { query: "slate" } })), ["field:road/plan/task.md", "studio:road/plan/task.md"])
  assert.deepEqual(sources(await desk_recall({ ...fixture, input: { topic: "inlay" } })), ["field:desks/track.md", "studio:desks/track.md"])
  await writeFile(fixture.env.HOME, "there/_meta/crew.json", "{}")
  assert.deepEqual(sources(await desk_search({ ...fixture, input: { query: "slate" } })), ["studio:road/plan/task.md"])
})

test("a registered Crew with a missing roster cannot warm a global index", async t => {
  const { env } = await machine(registry + crew)
  const root = path.join(env.HOME, "team")
  await writeFile(root, "desks/red/work/one/task.md", "lapis")
  const session = await startInProcess({
    argv: ["--root", root], env, runtimeImporter: async () => runtime, readinessPolicy: { semantic: "unsupported" },
  })
  t.after(() => session.close())
  await session.settled()
  const { payload } = await session.call("desk_search", { query: "lapis", desks: "current" })
  assert.deepEqual(payload.results, [])
  assert.equal(payload.skipped_desks[0].desk, "team")
  assert.equal(session.handle.session.context.search.filesOnly, true)
  await assert.rejects(fs.stat(path.join(root, ".state")), { code: "ENOENT" })
})

test("the sparse read keeps full-section terms, Unicode matches and the first section of a listing", async () => {
  const fixture = await machine()
  await writeFile(fixture.env.HOME, "there/road/plan/notes.md", `## First\n\ncafé\n\n## Second\n\ncafé ${"bay ".repeat(100)}south_gate`)
  const [, field] = readDesks(fixture).targets
  const [page] = await readFiles([field], { kind: "lexical", query: "cafe south_gate" })
  assert.equal(page.result.results[0].matched_terms, 2)
  assert.match(page.result.results[0].snippet, /south_gate/u)
  const [timeline] = await readFiles([field], { kind: "timeline", filters: { kind: "task-file" } })
  assert.match(timeline.result.results[0].snippet, /First/u)
  assert.doesNotMatch(timeline.result.results[0].snippet, /Second/u)
})

test("Crew windows use the last commit of clean files, not the checkout time", async () => {
  const fixture = await machine(registry + crew)
  const team = path.join(fixture.env.HOME, "team")
  const file = "desks/red/road/plan/task.md"
  await writeFile(team, "_meta/desks.md", roster)
  await writeFile(team, file, "lapis")
  await writeFile(team, "desks/blue/road/plan/task.md", "lapis")
  const git = (...args) => execFileSync("git", ["-C", team, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { env: { ...process.env, GIT_AUTHOR_DATE: "2020-03-02T12:00:00Z" }, encoding: "utf8" })
  git("init", "-q")
  git("add", ".")
  git("commit", "-qm", "Garden plan")
  const full = await readGitTimestampContextAsync(team, [file])
  assert.ok(full.commitTimes.has("desks/blue/road/plan/task.md"))
  const scoped = await readGitTimestampContextAsync(team, Array(120).fill(file), { person: "red" })
  assert.ok(scoped.commitTimes.has(file))
  assert.ok(!scoped.commitTimes.has("desks/blue/road/plan/task.md"))
  const search = filters => desk_search({ ...fixture, input: { desks: ["team"], query: "lapis", newest: true, filters } })
  const old = await search({ until: "2021-01-01" })
  assert.deepEqual(sources(old), [`team:${file}`])
  assert.equal(old.results[0].updated_at, "2020-03-02T12:00:00.000Z")
  await writeFile(team, file, "lapis revised")
  assert.deepEqual(sources(await search({ since: "2021-01-01" })), [`team:${file}`])
})

test("the live eval cannot pair a default miss with another call's narrowed hit", () => {
  const source = "road/card/task.md"
  const answer = `The east courtyard, code 1042. field: ${source}`
  const call = { name: "desk_recall", arguments: { topic: "marigold" } }
  const result = [{ desk: "field", path: source, snippet: "east courtyard 1042" }]
  const narrowed = { ...call, arguments: { ...call.arguments, desks: ["field"] } }
  assert.throws(() => verifyRecall([{ id: 1, call, result: [] }, { id: 2, call: narrowed, result }], answer, "1042", source), /No default recall/u)
  assert.throws(() => verifyRecall([{ id: 3, call, result }], "east courtyard 1042", "1042", source))
  verifyRecall([{ id: 4, call, result }], answer, "1042", source)
})

test("recall finds a fact only in the other registered desk and cites it without changing that desk", async () => {
  const fixture = await machine()
  const root = path.join(fixture.env.HOME, "there")
  await writeFile(root, ".state/desk-index.sqlite", "a stale index")
  const snapshot = async () => Promise.all((await fs.readdir(root, { recursive: true })).sort().map(async file => {
    const stat = await fs.stat(path.join(root, file))
    return [file, stat.mtimeMs, stat.isFile() && await fs.readFile(path.join(root, file), "utf8")]
  }))
  const before = await snapshot()
  const result = await desk_recall({ ...fixture, input: { topic: "cinnabar" } })
  assert.deepEqual(sources(result), ["field:road/plan/task.md"])
  assert.match(result.results[0].snippet, /west gate/u)
  assert.deepEqual(result.desks_searched, ["studio", "field"])
  assert.deepEqual(result.skipped_desks.map(d => d.desk), ["away"])
  assert.deepEqual(await snapshot(), before)
})

for (const [name, tool, key] of [["desk_search", desk_search, "query"], ["desk_recall", desk_recall, "topic"]]) {
  test(`${name} respects the requested names, skips absent desks and never accepts arbitrary paths`, async () => {
    const fixture = await machine()
    const read = (desks, more) => tool({ ...fixture, input: { [key]: "slate", desks, ...more } })
    assert.deepEqual(sources(await read()), ["field:road/plan/task.md", "studio:road/plan/task.md"])
    assert.deepEqual(sources(await read("current")), ["studio:road/plan/task.md"])
    assert.deepEqual(sources(await read(["field", "field"])), ["field:road/plan/task.md"])
    assert.deepEqual((await read(["away"])).skipped_desks.map(entry => entry.desk), ["away"])
    assert.equal((await read(undefined, { limit: 1 })).results.length, 1)
    for (const bad of [[], null, "all", [" "], [4], ["unknown"], [fixture.deskRoot]]) {
      await assert.rejects(read(bad), /desk_status/u)
    }
  })

  test(`${name} through MCP sees only the signed-in member and what the Crew shares, even when a different desk is bound`, async () => {
    const fixture = await machine(registry + crew)
    const team = path.join(fixture.env.HOME, "team")
    await writeFile(team, "_meta/desks.md", roster)
    for (const file of ["desks/red/road/plan/task.md", "_meta/policy.md", "desks/blue/road/plan/task.md", "road/plan/task.md", "_shared/wiki.md", "desks/red/private/task.md", "desks/red/road/plan/ignored.md"]) {
      await writeFile(team, file, "cinnabar")
    }
    await writeFile(team, ".gitignore", "ignored.md\n")
    await fs.mkdir(path.join(team, "desks/blue/.gitignore"))
    await fs.symlink(path.join(team, "desks/blue"), path.join(team, "desks/red/link"), "junction")
    const read = async (args = {}) => {
      const reply = await runtime.callTool({ ...fixture, name, input: { [key]: "cinnabar", desks: ["team"] }, ...args })
      assert.ok(!reply.isError, reply.content[0].text)
      return JSON.parse(reply.content[0].text)
    }
    const expected = ["team:_meta/policy.md", "team:_shared/wiki.md", "team:desks/red/road/plan/task.md"]
    assert.deepEqual(sources(await read({ env: { ...fixture.env, DESK_PERSON: "blue" } })), expected)
    const stale = async () => ({ results: [{ path: "desks/blue/road/plan/task.md" }] })
    assert.deepEqual(sources(await read({ deskRoot: team, person: "red", statusContext: { search: { lexical: stale, semantic: stale } } })), expected)
    assert.deepEqual(sources(await read({ env: { ...fixture.env, DESK_IDENTITY: "outsider" } })), [])
    await fs.rm(path.join(team, "_meta/desks.md"))
    assert.deepEqual(sources(await read()), [])
  })
}

test("the newest window, track, archive scope and global limit apply across desks", async () => {
  const fixture = await machine()
  await writeFile(fixture.env.HOME, "there/other/plan/task.md", "---\nupdated: 2026-03-01\n---\nSlate")
  await writeFile(fixture.env.HOME, "there/_archive/old/task.md", "cinnabar")
  const read = input => desk_search({ ...fixture, input })
  assert.deepEqual(sources(await read({ query: "slate", newest: true, filters: { track: "road" }, limit: 1 })), ["field:road/plan/task.md"])
  assert.deepEqual(sources(await read({ filters: { since: "2026-02-01", until: "2026-02-28" } })), ["field:road/plan/task.md"])
  assert.deepEqual(sources(await read({ query: "cinnabar" })), ["field:road/plan/task.md"])
  assert.deepEqual(sources(await read({ query: "x", newest: true })), [])
  assert.deepEqual(sources(await desk_recall({ ...fixture, input: { topic: "cinnabar", scope: "archived" } })), ["field:_archive/old/task.md"])
})

test("a read-only MCP session uses its own registry, responds during file search and opens no on-disk indexes", async t => {
  const { deskRoot, env } = await machine()
  await writeFile(env.HOME, "there/_planning/day.md", "sunflower")
  const desk = await startInProcess({
    argv: ["--root", deskRoot], env: { ...env, DESK_READ_ONLY_CHILD: "1" },
    runtimeImporter: async () => runtime, readinessPolicy: { semantic: "unsupported" },
  })
  t.after(() => desk.close())
  await desk.settled()
  const catalog = (await desk.client.listTools()).tools
  for (const name of ["desk_recall", "desk_search"]) {
    const tool = catalog.find(entry => entry.name === name)
    assert.equal(tool.annotations.readOnlyHint, true)
    assert.ok(tool.inputSchema.properties.desks)
  }
  const lookup = desk.call("desk_recall", { topic: "sunflower" })
  await desk.client.ping()
  assert.deepEqual(sources((await lookup).payload), ["field:_planning/day.md"])
  assert.deepEqual(sources((await desk.call("desk_search", { query: "slate", desks: ["studio"] })).payload), ["studio:road/plan/task.md"])
  assert.equal((await desk.call("desk_doctor", { reindex: true })).payload.action, "not_needed")
  for (const root of ["here", "there"]) await assert.rejects(fs.stat(path.join(env.HOME, root, ".state")), { code: "ENOENT" })
})

test("Crew warm-up and invalidated membership never open the repository-wide index", async () => {
  const fixture = await machine(registry + crew)
  const root = path.join(fixture.env.HOME, "team")
  await writeFile(root, "_meta/desks.md", roster)
  await writeFile(root, "desks/red/work/one/task.md", "cinnabar")
  await writeFile(root, "desks/blue/work/one/task.md", "cinnabar")
  const engine = runtime.createSearchEngine({ deskRoot: root, person: "red", env: fixture.env })
  engine.warm()
  engine.noteChange("desks/red/work/one/task.md")
  const read = person => desk_search({ ...fixture, person, deskRoot: root, search: engine, input: { query: "cinnabar", desks: "current" } })
  assert.deepEqual(sources(await read("red")), ["team:desks/red/work/one/task.md"])
  assert.deepEqual(sources(await read("unknown")), [])
  const direct = await engine.semantic({ topic: "cinnabar", deskRoot: fixture.deskRoot })
  assert.deepEqual(direct.results.map(row => row.path), ["desks/red/work/one/task.md"])
  await fs.mkdir(path.join(root, ".gitignore"))
  assert.equal((await engine.lexical({ query: "cinnabar" })).skipped_desks[0].desk, "team")
  await fs.rmdir(path.join(root, ".gitignore"))
  await fs.unlink(path.join(root, "_meta/desks.md"))
  assert.deepEqual(sources(await read("red")), [])
  assert.deepEqual((await engine.lexical({ query: "cinnabar" })).results, [])
  await engine.close()
  await assert.rejects(fs.stat(path.join(root, ".state")), { code: "ENOENT" })
})

test("boot names only readable desks; links, absent folders and missing Crew membership never widen reads", async () => {
  const fixture = await machine(registry + "| shortcut | ~/link | example/link |\n" + crew)
  const home = fixture.env.HOME
  await writeFile(home, "outside/track/task/task.md", "forbidden")
  await fs.symlink(path.join(home, "outside"), path.join(home, "link"), "junction")
  await writeFile(home, "team/_meta/desks.md", roster)
  await fs.mkdir(path.join(home, "team/desks"))
  await fs.symlink(path.join(home, "outside"), path.join(home, "team/desks/red"), "junction")
  const describe = () => readDesks(fixture).targets.map(target => target.name)
  const boot = () => formatBootText({ status: "ready", recall_desks: describe() })
  assert.match(boot(), /Recall covers 2 desks: studio, field\./u)
  await fs.symlink(path.join(home, "outside"), path.join(home, "there/_meta"), "junction")
  assert.match(boot(), /Recall covers 1 desk: studio\./u)
  assert.deepEqual(sources(await desk_search({ ...fixture, input: { query: "forbidden" } })), [])
  await fs.symlink(path.join(home, "outside"), path.join(home, "here/_meta"), "junction")
  assert.match(boot(), /Recall covers 0 desks\./u)
})

test("without a trusted registry only the current desk is searched, including in a hosted session", async () => {
  const fixture = await machine()
  await writeFile(fixture.deskRoot, "_meta/desks.md", registry)
  const all = await desk_search({ ...fixture, env: { ...fixture.env, DESK_HOSTED: "1" } })
  assert.deepEqual(sources(all), ["here:road/plan/task.md"])
  await fs.unlink(path.join(fixture.env.HOME, ".config/desk/registry-path"))
  const current = await desk_recall({ ...fixture, input: { topic: "slate" } })
  assert.deepEqual(sources(current), ["here:road/plan/task.md"])
  assert.equal(current.desk_searched.root, fixture.deskRoot)
  assert.deepEqual((await desk_recall(fixture)).results, [])
})

test("keep current meaning hits beside exact matches, even at identical relative paths", async () => {
  const fixture = await machine()
  const search = runtime.createSearchEngine({
    deskRoot: fixture.deskRoot, linkedWorktree: true, stateDir: path.join(fixture.env.HOME, "state/search/studio"),
    loadModel: async () => ({ embed: () => new Float32Array([1, 0]), dimension: 2 }),
  })
  try {
    search.warm()
    await search.settled()
    const found = await desk_recall({ ...fixture, search, input: { topic: "cinnabar" } })
    assert.deepEqual(sources(found), ["field:road/plan/task.md", "studio:road/plan/task.md"])
    assert.equal(found.search_mode, "meaning_and_exact_words")
    assert.deepEqual(found.results.map(hit => hit.match), ["exact_words", "meaning"])
    assert.match(found.note, /field/u)
  } finally {
    await search.close()
  }
})

test("bad excludes skip only the unreadable sibling; cancellation is never reported as an empty search", async () => {
  const fixture = await machine()
  const { targets } = readDesks(fixture)
  const pages = await readFiles(targets, { kind: "recall", topic: "cinnabar" })
  assert.equal(pages[1].result.results[0].match, "exact_words")
  await fs.mkdir(path.join(fixture.env.HOME, "there/.gitignore"))
  assert.equal((await readFiles(targets, { kind: "lexical", query: "slate" }))[1].desk, "field")
  const result = await desk_search({ ...fixture, input: { query: "slate" } })
  assert.deepEqual(sources(result), ["studio:road/plan/task.md"])
  assert.match(result.skipped_desks.find(d => d.desk === "field").reason, /readable/u)
  const controller = new AbortController()
  const pending = searchFiles(targets, { kind: "lexical", query: "slate" }, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  await assert.rejects(desk_recall({ ...fixture, input: {}, signal: controller.signal }), { name: "AbortError" })
})

test("Crew discovery itself prunes other folders and linked files, including on a mislabeled solo row", async () => {
  const fixture = await machine()
  const other = path.join(fixture.env.HOME, "there")
  await writeFile(other, "_meta/desks.md", roster)
  await writeFile(other, "_meta/process.md", "slate")
  await writeFile(other, "desks/red/work/one/task.md", "slate")
  await writeFile(other, "desks/red/notes.md", "not a track document")
  await writeFile(other, "desks/blue/work/one/task.md", "slate")
  await writeFile(other, "task.md", "slate")
  await fs.link(path.join(other, "task.md"), path.join(other, "desks/red/work/one/outside.md"))
  const { targets } = readDesks(fixture)
  const [, field] = await readFiles(targets, { kind: "recall", topic: "slate", scope: "active" })
  assert.deepEqual(field.result.results.map(hit => hit.path).sort(), ["_meta/process.md", "desks/red/work/one/task.md"])
})

test("bad rows fail closed and a linked session reads its own copy of a registered desk", async () => {
  const fixture = await machine()
  const linked = path.join(fixture.env.HOME, "copy")
  await writeFile(linked, "_planning/note.md", "slate")
  await writeFile(fixture.env.HOME, "there/_meta", "not a directory")
  const { targets, skipped } = readDesks({ ...fixture, deskRoot: linked, primary: fixture.deskRoot })
  assert.deepEqual(targets.map(t => t.path), [linked])
  assert.equal(skipped[0].desk, "field")
  assert.match(skipped[0].reason, /_meta/u)
  assert.deepEqual((await readFiles(targets, { kind: "lexical", query: "slate" }))[0].result.results.map(hit => hit.path), ["_planning/note.md"])
  assert.equal(readDesks({ deskRoot: linked, env: {} }).targets[0].name, "copy")
  await writeFile(fixture.deskRoot, "_meta/desks.md", `${roster}| .. | invalid |\n`)
  assert.deepEqual(readDesks({ ...fixture, desks: "current", person: ".." }).targets, [])
})

test("equal times and scores are deterministic across desks", async () => {
  const fixture = await machine()
  await fs.rename(path.join(fixture.env.HOME, "there/road"), path.join(fixture.env.HOME, "there/apple"))
  await writeFile(fixture.env.HOME, "there/apple/plan/task.md", "---\nupdated: 2026-01-01\n---\nSlate")
  for (const newest of [true, false]) {
    const page = await desk_search({ ...fixture, input: { query: "slate", newest, limit: 1 }, opts: { now: Date.parse("2026-03-01") } })
    assert.equal(page.results[0].desk, "field")
  }
})

test("desk_search reads one whole file by path, within the same member and exclusion limits as a search", async () => {
  const fixture = await machine(registry + crew)
  const team = path.join(fixture.env.HOME, "team")
  await writeFile(team, "_meta/desks.md", roster)
  await writeFile(team, "_shared/home/list.md", "# List\n\n- slate\n")
  await writeFile(team, "desks/red/loose.md", "mine")
  await writeFile(team, "desks/blue/loose.md", "theirs")
  await writeFile(team, "_shared/ignored.md", "hidden")
  await writeFile(team, "_shared/data.txt", "not markdown")
  await writeFile(team, ".gitignore", "ignored.md\n")
  await fs.symlink(path.join(team, "desks/blue"), path.join(team, "_shared/link"), "junction")
  await fs.link(path.join(team, "desks/blue/loose.md"), path.join(team, "_shared/hardlink.md"))
  const read = file => desk_search({ ...fixture, input: { path: file, desks: ["team"] } })
  const list = await read("_shared/home/list.md")
  assert.equal(list.content, "# List\n\n- slate\n")
  assert.equal(list.desk, "team")
  assert.match(list.hash, /^[0-9a-f]{64}$/u)
  assert.equal((await read("desks/red/loose.md")).content, "mine")
  assert.equal((await desk_search({ ...fixture, input: { path: "road/plan/task.md" } })).desk, "studio")
  for (const bad of ["desks/blue/loose.md", "_shared/link/loose.md", "_shared/hardlink.md", "_shared/ignored.md", "_shared/data.txt", "_shared", "_shared/none.md", "_shared/../desks/blue/loose.md", "/etc/hosts", ".git/config", ""]) {
    await assert.rejects(read(bad), { code: "desk_search_path_not_found" })
  }
})

test("a Crew member finds the plain notes on their own desk, and never another member's", async () => {
  const fixture = await machine(registry + crew)
  const team = path.join(fixture.env.HOME, "team")
  await writeFile(team, "_meta/desks.md", roster)
  await writeFile(team, "desks/red/reminders.md", "cinnabar reminder")
  await writeFile(team, "desks/red/notes/dentist.md", "cinnabar dentist")
  await writeFile(team, "desks/red/_meta/scratch.md", "cinnabar scratch")
  await writeFile(team, "desks/blue/reminders.md", "cinnabar theirs")
  for (const input of [{ query: "cinnabar" }, { newest: true }]) {
    const { results } = await desk_search({ ...fixture, input: { ...input, desks: ["team"] } })
    const found = results.map((hit) => hit.path).filter((file) => /reminders|dentist|scratch/u.test(file)).sort()
    assert.deepEqual(found, ["desks/red/notes/dentist.md", "desks/red/reminders.md"])
  }
})

test("a desk of one's own finds a plain note in any folder, and leaves the repository's own files alone", async () => {
  const fixture = await machine()
  const studio = path.join(fixture.env.HOME, "here")
  await writeFile(studio, "notes/keys.md", "cinnabar keys")
  await writeFile(studio, "README.md", "cinnabar readme")
  await writeFile(studio, "_scratch/keys.md", "cinnabar scratch")
  const { results } = await desk_search({ ...fixture, input: { query: "cinnabar", desks: "current" } })
  assert.deepEqual(results.map((hit) => hit.path), ["notes/keys.md"])
})

test("reading one file says who last changed it and what they changed", async () => {
  const fixture = await machine(registry + crew)
  const team = path.join(fixture.env.HOME, "team")
  await writeFile(team, "_meta/desks.md", roster)
  await writeFile(team, "desks/red/AGENTS.md", "red")
  const git = (...args) => execFileSync("git", ["-C", team, "-c", "user.name=blue", "-c", "user.email=blue@example.invalid", ...args])
  git("init", "-q")
  for (const text of ["- slate\n", "- slate\n- cinnabar\n"]) {
    await writeFile(team, "_shared/list.md", text)
    git("add", ".")
    git("commit", "-qm", "List")
  }
  await writeFile(team, "_shared/new.md", "- ochre\n")
  assert.equal((await desk_search({ ...fixture, input: { path: "_shared/new.md", desks: ["team"] } })).last_change, undefined)
  const { last_change } = await desk_search({ ...fixture, input: { path: "_shared/list.md", desks: ["team"] } })
  assert.equal(last_change.by, "blue")
  assert.match(last_change.diff, /^@@.*@@\n?.*\n\+- cinnabar$/u)
})

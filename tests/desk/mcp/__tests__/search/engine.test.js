import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { syncBuiltinESMExports } from "node:module"
import threads, { MessageChannel } from "node:worker_threads"
import { existsSync, promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { StatementSync } from "node:sqlite"
import * as path from "node:path"
import Database from "../../../../../plugins/desk/mcp/src/db/sqlite.js"
import { closeDb, indexDbPath, openDb } from "../../../../../plugins/desk/mcp/src/db/init.js"
import { createSearchEngine, SEARCH_WORDING } from "../../../../../plugins/desk/mcp/src/search/engine.js"
import { answerWithin } from "../../../../../plugins/desk/mcp/src/search/read-files.js"
import { loadEmbedder } from "../../../../../plugins/desk/mcp/src/search/embedder.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { mkTempDeskRoot, writeFile } from "../tools/_search_helpers.js"
import { fixtureModel } from "./_model_fixture.js"
import { removeTree } from "../_remove_tree.js"

const CAR = "# Car notes\n\nMy car engine is about the vehicle.\n"
const SOUP = "# Kitchen\n\nA soup recipe for the kitchen.\n"
const GARDEN = "# Garden\n\nFlowers and plants in the soil.\n"

// The fixture model through the real embedder; `calls` lists every text it embedded.
function countingModel() {
  const fixture = fixtureModel()
  const calls = []
  const loadModel = async ({ stateDir }) => {
    const model = await loadEmbedder({ stateDir, fetch: fixture.fetch, model: fixture.model })
    return { ...model, embed: (text) => { calls.push(text); return model.embed(text) } }
  }
  return { loadModel, calls }
}

async function desk(files) {
  const root = await mkTempDeskRoot()
  for (const [rel, body] of Object.entries(files)) await writeFile(root, rel, body)
  return root
}

function engineFor(t, deskRoot, options = {}) {
  const engine = createSearchEngine({ deskRoot, pauseMs: 0, cleanup: () => ({ removed: false, bytes: 0 }), ...options })
  t.after(() => engine.close())
  return engine
}

async function until(condition) {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 2))
}

test("before the model is ready, recall answers with exact words and says meaning search is getting ready", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": SOUP })
  let release
  // A model still loading after the short wait: exact words answer.
  const engine = engineFor(t, deskRoot, { modelWaitMs: 0, loadModel: () => new Promise((resolve) => { release = resolve }) })
  const result = await engine.semantic({ kind: "recall", topic: "soup" })
  assert.equal(result.search_mode, "exact_words")
  assert.equal(result.note, SEARCH_WORDING.recallGettingReady)
  assert.deepEqual(result.results.map((r) => [r.path, r.match]), [["food/task-b/task.md", "exact_words"]])
  assert.deepEqual(engine.searchStatus(), { state: "getting_ready", message: SEARCH_WORDING.gettingReady, sections_total: 2, sections_ready: 0, model: "minishlab/potion-base-8M@bf8b0566" })
  release(null)
})

test("once embedded, recall ranks by meaning, and status says search is ready", async (t) => {
  const deskRoot = await desk({
    "cars/task-a/task.md": CAR,
    "cars/task-c/task.md": `${CAR}\n## More\n\nThe automobile again.\n`,
    "food/task-b/task.md": SOUP,
    "garden/task-d/task.md": GARDEN,
    "garden/_archive/old/task.md": GARDEN,
  })
  const engine = engineFor(t, deskRoot, countingModel())
  await engine.reindex()
  await engine.settled()
  // Five documents, four distinct section texts: a text shared by two documents is embedded once.
  assert.deepEqual(engine.searchStatus(), { state: "ready", message: SEARCH_WORDING.ready, sections_total: 4, sections_ready: 4, model: "minishlab/potion-base-8M@bf8b0566" })
  const recall = await engine.semantic({ kind: "recall", topic: "automobile", limit: 2 })
  assert.equal(recall.search_mode, "meaning")
  assert.deepEqual(recall.results.map((r) => r.path).sort(), ["cars/task-a/task.md", "cars/task-c/task.md"])
  assert.ok(recall.results.every((r) => ["meaning", "meaning_and_exact_words"].includes(r.match) && r.score > 0))
  // Equal scores are ordered by path; the archive is searched by default and left out with scope "active".
  const garden = await engine.semantic({ kind: "recall", topic: "flowers", limit: 99 })
  assert.deepEqual(garden.results.slice(0, 2).map((r) => r.path), ["garden/_archive/old/task.md", "garden/task-d/task.md"])
  const active = await engine.semantic({ kind: "recall", topic: "flowers", scope: "active", limit: 0 })
  assert.equal(active.results[0].path, "garden/task-d/task.md")
  assert.ok(!active.results.some((r) => r.path.includes("_archive")))
  assert.deepEqual(await engine.semantic({ kind: "recall", topic: "  " }), { topic: "", results: [], note: "empty topic" })
  assert.deepEqual(await engine.semantic({ kind: "recall" }), { topic: "", results: [], note: "empty topic" })
})

test("a recall that cannot catch up or search by meaning in time answers with exact words and says so", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": SOUP })
  // With nothing read before, there is nothing to answer from sooner.
  const first = createSearchEngine({ deskRoot, pauseMs: 0, answerWithinMs: 0, cleanup: () => ({ removed: false, bytes: 0 }), ...countingModel() })
  const waited = await first.semantic({ kind: "recall", topic: "soup" })
  assert.equal(waited.results[0].path, "food/task-b/task.md")
  await first.settled()
  await first.close()

  await writeFile(deskRoot, "food/task-c/task.md", SOUP)
  const engine = engineFor(t, deskRoot, { answerWithinMs: 0, ...countingModel() })
  const behind = await engine.semantic({ kind: "recall", topic: "soup" })
  assert.deepEqual([behind.search_mode, behind.note], ["exact_words", SEARCH_WORDING.recallBehind])
  assert.deepEqual(behind.results.map((r) => r.path), ["food/task-b/task.md"])
  await engine.settled()

  const timely = engineFor(t, deskRoot, countingModel())
  await timely.reindex()
  await timely.settled()
  assert.equal((await timely.semantic({ kind: "recall", topic: "soup" })).search_mode, "meaning")
  let clock = 0
  const busy = t.mock.method(performance, "now", () => clock += 60_000)
  const slow = await timely.semantic({ kind: "recall", topic: "soup" })
  busy.mock.restore()
  assert.deepEqual([slow.search_mode, slow.note], ["exact_words", SEARCH_WORDING.recallTooSlow])
  assert.deepEqual(slow.results.map((r) => r.path).sort(), ["food/task-b/task.md", "food/task-c/task.md"])

  const spent = engineFor(t, deskRoot, countingModel())
  await writeFile(deskRoot, "food/task-e/task.md", SOUP)
  assert.equal((await spent.semantic({ kind: "recall", topic: "soup", answerWithinMs: 0 })).note, SEARCH_WORDING.recallBehind, "a call that already waited gets less time")
  await spent.settled()
  assert.deepEqual([answerWithin(), answerWithin(45_000), answerWithin(90_000)], [20_000, 5_000, 1_000])
})

test("an edit embeds only the changed section, and vectors survive a restart", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": `${CAR}\n## Second\n\nThe engine status.\n`, "food/task-b/task.md": SOUP })
  const first = countingModel()
  const engine = createSearchEngine({ deskRoot, pauseMs: 0, cleanup: () => ({ removed: false, bytes: 0 }), ...first })
  await engine.reindex()
  await engine.settled()
  assert.equal(first.calls.length, 3)
  await writeFile(deskRoot, "food/task-b/task.md", `${SOUP}\nKitchen notes.\n`)
  engine.noteChange("food/task-b/task.md")
  await engine.lexical({ query: "kitchen" })
  await engine.settled()
  assert.deepEqual(first.calls.slice(3), [`${SOUP.trim()}\n\nKitchen notes.`])
  await engine.close()
  assert.ok(existsSync(path.join(deskRoot, ".state", "desk-vectors.sqlite")))

  const second = countingModel()
  const restarted = engineFor(t, deskRoot, second)
  await restarted.reindex()
  await restarted.settled()
  assert.equal(second.calls.length, 0, "nothing is embedded again after a restart")
  const recall = await restarted.semantic({ kind: "recall", topic: "recipe" })
  assert.deepEqual(second.calls, ["recipe"])
  assert.equal(recall.results[0].path, "food/task-b/task.md")
})

test("while sections are being prepared, recall adds exact-word matches and says how many sections remain", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": SOUP, "garden/task-d/task.md": GARDEN })
  const engine = engineFor(t, deskRoot, { ...countingModel(), batchSize: 1, pauseMs: 300 })
  await engine.lexical({ query: "car" })
  await until(() => engine.searchStatus().state === "preparing")
  const status = engine.searchStatus()
  assert.equal(status.message, SEARCH_WORDING.preparing(status.sections_total - status.sections_ready, status.sections_total))
  const recall = await engine.semantic({ kind: "recall", topic: "soup kitchen", limit: 3 })
  assert.equal(recall.search_mode, "meaning_and_exact_words")
  assert.match(recall.note, /^[12] of 3 desk sections are still being prepared for meaning-based search, so exact-word matches are included\.$/)
  assert.ok(recall.results.some((r) => r.path === "food/task-b/task.md"))
  assert.equal(new Set(recall.results.map((r) => r.path)).size, recall.results.length)
})

test("exact-word search and timeline read the in-memory index and leave out meaning-search fields", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": `${SOUP}\nSee [car](../../cars/task-a/task.md).\n` })
  const engine = engineFor(t, deskRoot, { semantic: "unsupported" })
  const search = await engine.lexical({ kind: "lexical", query: "soup" })
  assert.deepEqual(search.results.map((r) => r.path), ["food/task-b/task.md"])
  assert.equal(search.semantic_note, undefined)
  const timeline = await engine.lexical({ kind: "timeline", query: "car" })
  assert.equal(timeline.semantic_unavailable, undefined)
  assert.ok(timeline.results.length >= 1)
  // With meaning-based search off there is no vector store: recall answers with exact words.
  assert.equal((await engine.semantic({ kind: "recall", topic: "soup" })).search_mode, "exact_words")
  assert.deepEqual(engine.searchStatus(), { state: "exact_words_only", message: "Meaning-based search is off for this desk; exact-word search is ready." })
  assert.ok(!existsSync(path.join(deskRoot, ".state", "desk-vectors.sqlite")))
})

test("the watcher marks the index stale for desk files, not for Git or state files, and a failed watcher reads the desk every time", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR })
  let notify
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: (_root, _options, callback) => { notify = callback; return { close() {} } } })
  await engine.lexical({ query: "car" })
  await writeFile(deskRoot, "food/task-b/task.md", SOUP)
  notify("change", path.join(".git", "index"))
  assert.equal((await engine.lexical({ query: "soup" })).results.length, 0)
  notify("rename", path.join("food", "task-b", "task.md"))
  assert.equal((await engine.lexical({ query: "soup" })).results.length, 1)
  await writeFile(deskRoot, "garden/task-d/task.md", GARDEN)
  notify("rename", null)
  assert.equal((await engine.lexical({ query: "flowers" })).results.length, 1)

  const throwing = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => { throw new Error("no watch") } })
  await throwing.lexical({ query: "car" })
  await writeFile(deskRoot, "more/task-e/task.md", "# Plants\n\nsoil\n")
  assert.equal((await throwing.lexical({ query: "soil" })).results.length, 2)

  const watcher = Object.assign(new EventEmitter(), { close() {} })
  const failing = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => watcher })
  await failing.lexical({ query: "car" })
  watcher.emit("error", new Error("watch failed"))
  await writeFile(deskRoot, "more/task-f/task.md", "# Plants\n\nsoil again\n")
  assert.equal((await failing.lexical({ query: "soil" })).results.length, 3)
})

test("a model that fails to load is reported plainly and tried again later; an embedding failure waits for the next change", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR })
  let clock = 0
  let attempts = 0
  const working = countingModel()
  const engine = engineFor(t, deskRoot, {
    now: () => clock,
    loadModel: async (options) => {
      attempts += 1
      if (attempts === 1) throw new Error("offline")
      if (attempts === 2) return { id: "broken", embed: () => { throw new Error("embedding failed") } }
      return working.loadModel(options)
    },
  })
  await engine.reindex()
  await engine.settled()
  assert.deepEqual(engine.searchStatus(), { state: "model_unavailable", message: SEARCH_WORDING.modelFailed("offline"), sections_total: 1, sections_ready: 0, model: "minishlab/potion-base-8M@bf8b0566" })
  assert.equal((await engine.semantic({ kind: "recall", topic: "car" })).search_mode, "exact_words")
  await engine.settled()
  assert.equal(attempts, 1, "no retry within a minute")
  clock = 61_000
  await engine.reindex()
  await engine.settled()
  assert.equal(attempts, 2)
  assert.equal(engine.searchStatus().state, "getting_ready", "a model that could not embed is dropped")
  await engine.reindex()
  await engine.settled()
  assert.equal(attempts, 3)
  assert.equal(engine.searchStatus().state, "ready")
})

test("a recall whose model file has gone answers with exact words, and the next one downloads it again", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR })
  const engine = engineFor(t, deskRoot, { ...countingModel(), watch: () => ({ close() {} }) })
  await engine.reindex()
  await engine.settled()
  await removeTree(path.join(deskRoot, ".state", "embedding-model"))
  const first = await engine.semantic({ kind: "recall", topic: "automobile soup" })
  assert.equal(first.search_mode, "exact_words")
  assert.equal(first.note, SEARCH_WORDING.recallGettingReady)
  const second = await engine.semantic({ kind: "recall", topic: "automobile soup" })
  assert.equal(second.search_mode, "meaning")
  assert.equal(second.results[0].path, "cars/task-a/task.md")
})

test("a changed Markdown file is reread on its own; a folder, a vanished folder or a .gitignore reads the whole desk", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "data.json": "{}" })
  let notify
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: (_root, _options, callback) => { notify = callback; return { close() {} } } })
  const hits = async (query) => (await engine.lexical({ query })).results.map((result) => result.path)
  assert.deepEqual(await hits("car"), ["cars/task-a/task.md"])
  await writeFile(deskRoot, "food/task-b/task.md", SOUP)
  await writeFile(deskRoot, "garden/task-d/task.md", GARDEN)
  notify("rename", "food/task-b/task.md")
  assert.deepEqual(await hits("soup"), ["food/task-b/task.md"])
  assert.deepEqual(await hits("flowers"), [], "only the named file was read")
  // A file that is not Markdown, present or gone, moves nothing.
  notify("change", "data.json")
  notify("rename", "notes.tmp")
  assert.deepEqual(await hits("flowers"), [])
  notify("rename", "garden")
  assert.deepEqual(await hits("flowers"), ["garden/task-d/task.md"])
  await writeFile(deskRoot, "more/task-e/task.md", "# Plants\n\npebbles\n")
  notify("rename", "gone-folder")
  assert.deepEqual(await hits("pebbles"), ["more/task-e/task.md"])
  await writeFile(deskRoot, "more/task-f/task.md", "# Plants\n\ngravel\n")
  notify("change", ".gitignore")
  assert.deepEqual(await hits("gravel"), ["more/task-f/task.md"])

  // A Desk write names its file; a removed file, a file outside the index and a folder named like a file drop out.
  await writeFile(deskRoot, "more/task-g/task.md", "# Plants\n\nmoss\n")
  engine.noteChange("more\\task-g\\task.md")
  assert.deepEqual(await hits("moss"), ["more/task-g/task.md"], "noteChange is the call a Desk write makes")
  await removeTree(path.join(deskRoot, "food"))
  await writeFile(deskRoot, "deps/node_modules/x/task.md", SOUP)
  await fs.mkdir(path.join(deskRoot, "cars", "task-z", "task.md"), { recursive: true })
  for (const rel of ["food/task-b/task.md", "deps/node_modules/x/task.md", "cars/task-z/task.md"]) notify("rename", rel)
  assert.deepEqual(await hits("soup"), [])

  // A full read after an edit and a removal picks up both.
  await writeFile(deskRoot, "cars/task-a/task.md", "# Car notes\n\nA bicycle now.\n")
  await removeTree(path.join(deskRoot, "garden"))
  engine.noteChange(null)
  assert.deepEqual(await hits("bicycle"), ["cars/task-a/task.md"])
  assert.deepEqual(await hits("flowers"), [])
})

test("a search follows moved and archived task folders while the first archive read is paused", async (t) => {
  const deskRoot = await desk({
    "food/old/task.md": SOUP,
    "food/old/notes/recipe.md": SOUP,
    "food/old/.gitignore": "draft.md\n",
    "food/old/draft.md": SOUP,
    "food/finished/task.md": SOUP,
    "food/_archive/other/task.md": CAR,
  })
  const archive = path.join(deskRoot, "food/_archive")
  const reading = holdRead(t, path.join(archive, "other/task.md"))
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  const hits = async (scope) => (await engine.lexical({ query: "soup", scope })).results.map((r) => r.path).sort()
  assert.deepEqual(await hits(), ["food/finished/task.md", "food/old/notes/recipe.md", "food/old/task.md"])
  await reading.started
  const visits = t.mock.method(fs, "readdir")
  await fs.rename(path.join(deskRoot, "food/old"), path.join(deskRoot, "food/new"))
  engine.noteChange("food/old")
  engine.noteChange("food/new/task.md")
  await fs.rename(path.join(deskRoot, "food/finished"), path.join(archive, "finished"))
  engine.noteChange("food/finished")
  engine.noteChange("food/_archive/finished")
  assert.deepEqual(await hits("active"), ["food/new/notes/recipe.md", "food/new/task.md"])
  assert.ok(reading.paused())
  assert.ok(!visits.mock.calls.some((call) => call.arguments[0] === archive))
  const everything = hits("all")
  reading.resume()
  assert.deepEqual(await everything, ["food/_archive/finished/task.md", "food/new/notes/recipe.md", "food/new/task.md"])
  assert.deepEqual(await hits("archived"), ["food/_archive/finished/task.md"])
})

// Hold the first read of one file after taking its snapshot. A newer search can read the same file.
function holdRead(t, file) {
  const { readFile } = fs
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let reads = 0
  let paused = false
  t.mock.method(fs, "readFile", async (target, ...args) => {
    const body = await readFile(target, ...args)
    if (target === file && ++reads === 1) {
      paused = true
      started.resolve()
      await release.promise
      paused = false
    }
    return body
  })
  const deadline = setTimeout(release.resolve, 10_000)
  const resume = () => { clearTimeout(deadline); release.resolve() }
  t.after(resume)
  return { started: started.promise, resume, paused: () => paused, reads: () => reads }
}

async function moveDuringStartup(t, name = "old") {
  const deskRoot = await desk({
    [`food/${name}/task.md`]: SOUP,
    [`food/${name}/recipe.md`]: SOUP,
    "food/_archive/other/task.md": CAR,
  })
  const archive = holdRead(t, path.join(deskRoot, "food/_archive/other/task.md"))
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  const hits = async (scope) => (await engine.lexical({ query: "soup", scope })).results.map((r) => r.path).sort()
  const first = hits("all")
  await archive.started
  const move = async (from, to) => {
    await fs.rename(path.join(deskRoot, "food", from), path.join(deskRoot, "food", to))
    engine.noteChange(`food/${from}`)
    engine.noteChange(`food/${to}/task.md`)
  }
  await move(name, "new")
  return { deskRoot, engine, hits, first, archive, move }
}

for (const name of ["old.v1", "old.md", "_archive/old.md"]) {
  test(`a vanished task folder named ${name} moves its other files too`, async (t) => {
    const { hits, first, archive } = await moveDuringStartup(t, name)
    const active = await hits()
    archive.resume()
    await first
    const moved = ["food/new/recipe.md", "food/new/task.md"]
    assert.deepEqual([active, await hits("all")], [moved, moved])
  })
}

for (const source of ["old.v1", "old.md", "_archive/old.v1", "_archive/old.md"]) {
  test(`moving ${source} before its first index write finds the whole task`, async (t) => {
    const deskRoot = await desk({
      [`food/${source}/task.md`]: `---\ntrack: food\nstatus: drafting\n---\n${SOUP}`,
      [`food/${source}/recipe.md`]: SOUP,
      "food/_archive/other/task.md": CAR,
    })
    const reading = holdRead(t, path.join(deskRoot, "food", source, "recipe.md"))
    const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
    const hits = async (scope) => (await engine.lexical({ query: "soup", scope })).results.map((r) => r.path).sort()
    const first = hits("all")
    await reading.started
    if (source.startsWith("_archive/")) {
      await moveTask({ deskRoot, search: engine, input: { track: "food", slug: path.basename(source), to_slug: "new", unarchive: true } })
    } else {
      await fs.rename(path.join(deskRoot, "food", source), path.join(deskRoot, "food/new"))
      engine.noteChange(`food/${source}`)
      engine.noteChange("food/new/task.md")
      reading.resume()
    }
    const active = await hits()
    if (source.startsWith("_archive/")) assert.ok(reading.paused())
    reading.resume()
    await first
    const moved = ["food/new/recipe.md", "food/new/task.md"]
    assert.deepEqual([active, await hits("all")], [moved, moved])
  })
}

test("a failed replacement startup read also fails the search it superseded", async (t) => {
  const { deskRoot, engine, hits, archive, first } = await moveDuringStartup(t)
  const recipe = holdRead(t, path.join(deskRoot, "food/new/recipe.md"))
  const earlier = hits()
  await recipe.started
  await writeFile(deskRoot, "food/.gitignore", "recipe.md\n")
  const { readFile } = fs
  const denied = t.mock.method(fs, "readFile", async (file, ...args) => {
    if (file === path.join(deskRoot, "food/.gitignore")) throw Object.assign(new Error("denied"), { code: "EACCES" })
    return readFile(file, ...args)
  })
  engine.noteChange("food/.gitignore")
  await assert.rejects(hits(), { code: "exclusion_rules_unavailable" })
  recipe.resume()
  await assert.rejects(earlier, { code: "exclusion_rules_unavailable" })
  assert.ok(archive.paused())
  denied.mock.restore()
  assert.deepEqual(await hits(), ["food/new/task.md"])
  archive.resume()
  await first
})

test("saving two named files in a new task does not reread unrelated folders", async (t) => {
  const deskRoot = await desk({ "food/old/task.md": SOUP })
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  await engine.reindex()
  await fs.mkdir(path.join(deskRoot, "food/old/.gitignore"))
  for (const file of ["garden/new/task.md", "garden/new/recipe.md"]) {
    await writeFile(deskRoot, file, GARDEN)
    engine.noteChange(file)
  }
  const { results } = await engine.lexical({ query: "flowers" })
  assert.deepEqual(results.map((r) => r.path).sort(), ["garden/new/recipe.md", "garden/new/task.md"])
})

test("an archived file notification does not widen a new card's startup search", async (t) => {
  const archived = "food/_archive/old/task.md"
  const deskRoot = await desk({ "food/other/task.md": SOUP, [archived]: CAR })
  const reading = holdRead(t, path.join(deskRoot, archived))
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  const first = engine.lexical({ query: "car", scope: "all" })
  await reading.started
  await fs.mkdir(path.join(deskRoot, "food/other/.gitignore"))
  await writeFile(deskRoot, "garden/new/task.md", GARDEN)
  engine.noteChange("garden/new/task.md")
  engine.noteChange(archived)
  const { results } = await engine.lexical({ query: "flowers" })
  assert.deepEqual(results.map((r) => r.path), ["garden/new/task.md"])
  assert.ok(reading.paused())
  assert.equal(reading.reads(), 1)
  reading.resume()
  await first
})

for (const change of ["move back", "exclusion", "exclusion seen only by the full refresh"]) {
  test(`a late startup read cannot undo a newer ${change}`, async (t) => {
    const { deskRoot, engine, hits, first, archive, move } = await moveDuringStartup(t)
    const recipe = holdRead(t, path.join(deskRoot, "food/new/recipe.md"))
    const earlier = hits()
    await recipe.started
    if (change === "move back") await move("new", "old")
    else {
      await writeFile(deskRoot, "food/.gitignore", "recipe.md\n")
      engine.noteChange("food/.gitignore")
    }
    const expected = change === "move back" ? ["food/old/recipe.md", "food/old/task.md"] : ["food/new/task.md"]
    if (change !== "exclusion seen only by the full refresh") assert.deepEqual(await hits(), expected)
    assert.ok(archive.paused())
    archive.resume()
    await first
    assert.deepEqual(await hits("all"), expected)
    assert.ok(recipe.paused())
    recipe.resume()
    await earlier
    assert.deepEqual(await hits(), expected)
  })
}

test("searches following the same move share one startup read", async (t) => {
  const { deskRoot, hits, archive, first } = await moveDuringStartup(t)
  const recipe = holdRead(t, path.join(deskRoot, "food/new/recipe.md"))
  const active = hits()
  await recipe.started
  const visits = t.mock.method(fs, "readdir")
  const second = hits()
  recipe.resume()
  const moved = ["food/new/recipe.md", "food/new/task.md"]
  assert.deepEqual(await Promise.all([active, second]), [moved, moved])
  assert.ok(!visits.mock.calls.some((call) => call.arguments[0] === deskRoot))
  archive.resume()
  await first
})

test("closing waits for a startup search without reopening the archive", async (t) => {
  const { deskRoot, engine, hits, first, archive } = await moveDuringStartup(t)
  const recipe = holdRead(t, path.join(deskRoot, "food/new/recipe.md"))
  const searching = hits()
  await recipe.started
  archive.resume()
  await first
  const closing = engine.close()
  await new Promise((resolve) => setImmediate(resolve))
  recipe.resume()
  const [results] = await Promise.all([searching, closing])
  assert.deepEqual(results, ["food/new/recipe.md", "food/new/task.md"])
  assert.equal(archive.reads(), 1)
})

test("warm commits a new index off the answering thread before the first search", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR })
  const file = indexDbPath(path.join(deskRoot, ".state"))
  const exec = Database.prototype.exec
  let foregroundCommits = 0
  t.mock.method(Database.prototype, "exec", function (sql) {
    if (this.name === file && sql === "COMMIT") foregroundCommits++
    return exec.call(this, sql)
  })
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  assert.equal(engine.warm(), undefined)
  await engine.settled()
  const reader = new Database(file, { readonly: true })
  try {
    assert.deepEqual(reader.prepare("SELECT path FROM docs").pluck().all(), ["cars/task-a/task.md"])
  } finally {
    reader.close()
  }
  assert.equal(foregroundCommits, 0, "a slow background commit would hold up a pending status reply")
  assert.equal(engine.searchStatus().state, "exact_words_only")
  assert.deepEqual((await engine.lexical({ query: "car" })).results.map((result) => result.path), ["cars/task-a/task.md"])
})

// Pause the worker after it has read a real archive file, before its transaction. The server stays free to search.
async function holdWarmArchive(t, deskRoot, file) {
  const { Worker } = threads
  const { port1, port2 } = new MessageChannel()
  const started = once(port1, "message")
  const gate = `
    {
      const { gate, target } = require("node:worker_threads").workerData
      const fs = require("node:fs").promises
      const read = fs.readFile
      fs.readFile = async (file, ...args) => {
        const contents = await read(file, ...args)
        if (file === target) {
          gate.postMessage("paused")
          const [action] = await require("node:events").once(gate, "message")
          gate.close()
          if (action === "exit") process.exit(0)
        }
        return contents
      }
    }
  `
  const patched = t.mock.method(threads, "Worker", function (source, options) {
    if (options.workerData?.deskRoot !== deskRoot) return new Worker(source, options)
    return new Worker(gate + source, {
      ...options, workerData: { ...options.workerData, gate: port2, target: path.join(deskRoot, file) }, transferList: [port2],
    })
  })
  syncBuiltinESMExports()
  let expired = false
  const deadline = setTimeout(() => { expired = true; resume() }, 10000)
  const resume = (action = "resume") => { clearTimeout(deadline); port1.postMessage(action) }
  t.after(() => {
    resume()
    port1.close()
    port2.close()
    patched.mock.restore()
    syncBuiltinESMExports()
    assert.equal(expired, false, "the archive must stay paused until the test releases it")
  })
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  engine.warm()
  assert.deepEqual(await Promise.race([started, engine.settled()]), ["paused"])
  return { engine, resume }
}

test("a warm archive read lets active moves and a dotted folder restore keep their latest contents", async (t) => {
  const old = "food/_archive/old.md"
  const deskRoot = await desk({ [`${old}/task.md`]: SOUP, [`${old}/recipe.md`]: SOUP, "food/first/task.md": CAR, "food/finish/task.md": CAR })
  const { engine, resume } = await holdWarmArchive(t, deskRoot, `${old}/recipe.md`)
  const hits = async (query, scope) => (await engine.lexical({ query, scope })).results.map(r => r.path).sort()
  const move = async (from, to) => {
    await fs.rename(path.join(deskRoot, from), path.join(deskRoot, to))
    engine.noteChange(from)
    engine.noteChange(`${to}/task.md`)
  }
  await move(old, "food/restored")
  assert.deepEqual(await hits("soup"), ["food/restored/recipe.md", "food/restored/task.md"])
  await move("food/first", "food/latest")
  await move("food/finish", "food/_archive/finish")
  await writeFile(deskRoot, "food/restored/recipe.md", GARDEN)
  engine.noteChange("food/restored/recipe.md")
  assert.deepEqual(await hits("car"), ["food/latest/task.md"])
  assert.deepEqual(await hits("flowers"), ["food/restored/recipe.md"])
  resume()
  await engine.settled()
  // Inspect committed rows before a later search can repair stale data by rescanning.
  const reader = new Database(indexDbPath(path.join(deskRoot, ".state")), { readonly: true })
  try {
    assert.deepEqual(reader.prepare("SELECT path FROM docs ORDER BY path").pluck().all(),
      ["food/latest/task.md", "food/restored/recipe.md", "food/restored/task.md"])
    assert.match(reader.prepare("SELECT text FROM chunks JOIN docs ON docs.id = chunks.doc_id WHERE path = 'food/restored/recipe.md'").pluck().get(), /Flowers/)
  } finally {
    reader.close()
  }
  assert.deepEqual(await hits("soup", "all"), ["food/restored/task.md"])
  assert.deepEqual(await hits("flowers"), ["food/restored/recipe.md"])
  assert.deepEqual(await hits("car", "archived"), ["food/_archive/finish/task.md"])
})

test("a warm worker that exits before its final commit cannot mark a partial index ready", async (t) => {
  const archived = "food/_archive/old/task.md"
  const deskRoot = await desk({ "food/current/task.md": CAR, [archived]: SOUP })
  const { engine, resume } = await holdWarmArchive(t, deskRoot, archived)
  const result = engine.lexical({ query: "soup", scope: "all" })
  resume("exit")
  await assert.rejects(result, { code: "index_worker_stopped" })
  const recovery = engine.lexical({ query: "soup", scope: "all" })
  const closing = engine.close()
  assert.deepEqual((await recovery).results.map(row => row.path), [archived])
  await closing
  assert.equal(existsSync(indexDbPath(path.join(deskRoot, ".state")) + "-wal"), false)
})

test("a desk that cannot be read fails the search that needed it, and a background start swallows the failure", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR })
  const pluginRoot = await mkTempDeskRoot()
  await writeFile(pluginRoot, "artifacts/tombstones/tombstones.jsonl", "not json\n")
  const before = process.env.DESK_PLUGIN_ROOT
  process.env.DESK_PLUGIN_ROOT = pluginRoot
  t.after(() => { if (before === undefined) delete process.env.DESK_PLUGIN_ROOT; else process.env.DESK_PLUGIN_ROOT = before })
  const engine = engineFor(t, deskRoot, { semantic: "unsupported" })
  engine.warm()
  await engine.settled()
  await assert.rejects(engine.lexical({ query: "car" }), /tombstone ledger is invalid/)
  assert.deepEqual(engine.searchStatus(), { state: "exact_words_only", message: "Meaning-based search is off for this desk; exact-word search is ready." })
})

test("status says once the old search index was removed, in megabytes or gigabytes", async (t) => {
  const deskRoot = await desk({})
  const small = engineFor(t, deskRoot, { semantic: "unsupported", cleanup: async () => ({ removed: true, bytes: 82_000_000 }) })
  await small.settled()
  assert.equal(small.searchStatus().old_index_removed, "Desk removed its old search index (82 MB), which this version no longer uses.")
  const large = engineFor(t, deskRoot, { semantic: "unsupported", cleanup: () => ({ removed: true, bytes: 9_700_000_000 }) })
  await large.settled()
  assert.equal(large.searchStatus().old_index_removed, "Desk removed its old search index (9.7 GB), which this version no longer uses.")
})

test("by default the engine removes the old index from the desk's state folder", async (t) => {
  const deskRoot = await desk({ ".state/desk-index.sqlite": "old" })
  const engine = createSearchEngine({ deskRoot, semantic: "unsupported" })
  t.after(() => engine.close())
  // Whether it was removed depends on lsof being installed; either way the engine starts and the vectors file is not touched.
  assert.equal(typeof engine.searchStatus().message, "string")
})

test("starting search on a Git desk keeps its state folder out of Git", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR })
  assert.equal(spawnSync("git", ["init", "-q", deskRoot]).status, 0)
  const engine = engineFor(t, deskRoot, { semantic: "background", loadModel: async () => { throw new Error("offline") } })
  await engine.lexical({ query: "car" })
  await engine.settled()
  const status = spawnSync("git", ["-C", deskRoot, "status", "--short", "--untracked-files=all"], { encoding: "utf8" }).stdout
  assert.doesNotMatch(status, /\.state/u)
})

test("recall fuses meaning and exact words, so a runbook in an iteration folder that matches both comes first", async (t) => {
  // The case from a real desk: meaning alone ranked other task cards above the runbook the query names. The fixture
  // model knows none of the query's words, so meaning ties every document and orders them by path, the runbook second.
  const runbook = "desk-plugin/eng-workflow-v2/desk/2026-10-22-out-of-alpha/promotion-runbook.md"
  const deskRoot = await desk({
    "agent-capacity/claude-swap-upkeep/task.md": "# Swap upkeep\n\nCar engine vehicle.\n",
    "friends/friends-trust-layer-hardened/task.md": "# Trust layer\n\nKitchen soup promotion.\n",
    "sanctuary-server/butler-one-command-upgrade/task.md": "# Butler upgrade\n\nGarden plants soil.\n",
    // Its path holds two of the query's words, the runbook's four.
    "desk-plugin/eng-workflow-v2/desk/2026-10-22-out-of-alpha/progress.md": "# Progress\n\nCar notes.\n",
    [runbook]: "# Out of alpha promotion runbook\n\nThe steps that promote Desk out of alpha.\n",
  })
  const engine = engineFor(t, deskRoot, countingModel())
  await engine.reindex()
  await engine.settled()
  const recall = await engine.semantic({ kind: "recall", topic: "out of alpha promotion runbook", limit: 3 })
  assert.equal(recall.search_mode, "meaning")
  assert.deepEqual(recall.results[0], { ...recall.results[0], path: runbook, match: "meaning_and_exact_words" })
})

test("a new server on a desk whose vectors are stored answers its first recall by meaning", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": SOUP })
  const first = createSearchEngine({ deskRoot, pauseMs: 0, cleanup: () => ({ removed: false, bytes: 0 }), ...countingModel() })
  await first.reindex()
  await first.settled()
  await first.close()
  const second = countingModel()
  let loads = 0
  const engine = engineFor(t, deskRoot, {
    loadModel: async (opts) => { loads += 1; return second.loadModel(opts) },
  })
  // Warming when all vectors are already stored does not load the 30 MB embedding model (#2308).
  engine.warm()
  await engine.settled()
  assert.equal(loads, 0, "no model load when 0 sections need embedding")
  assert.equal(engine.searchStatus().state, "ready")
  const recall = await engine.semantic({ kind: "recall", topic: "automobile" })
  assert.equal(loads, 1)
  assert.equal(recall.search_mode, "meaning")
  assert.equal(recall.results[0].path, "cars/task-a/task.md")
  // Only the query was embedded: the sections' vectors came from the file the first server wrote.
  assert.deepEqual(second.calls, ["automobile"])
})

test("the model is dropped when idle, searchStatus is kept, and the next recall loads it again (#2308, #2370)", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": SOUP })
  const counter = countingModel()
  let loads = 0
  const engine = engineFor(t, deskRoot, {
    modelIdleMs: 25,
    watch: () => ({ close() {} }),
    loadModel: async (opts) => { loads += 1; return counter.loadModel(opts) },
  })
  await engine.reindex()
  await engine.settled()
  assert.equal(loads, 1)
  assert.equal(engine.searchStatus().state, "ready")

  // Wait for model eviction.
  await new Promise((resolve) => setTimeout(resolve, 110))
  // Status still reports ready without reloading the model.
  assert.deepEqual(engine.searchStatus(), {
    state: "ready",
    message: SEARCH_WORDING.ready,
    sections_total: 2,
    sections_ready: 2,
    model: "minishlab/potion-base-8M@bf8b0566",
  })
  assert.equal(loads, 1)

  // An exact-word search does not need the model.
  const lex = await engine.lexical({ query: "soup" })
  assert.deepEqual(lex.results.map((r) => r.path), ["food/task-b/task.md"])
  await engine.settled()
  assert.equal(loads, 1, "lexical search after eviction does not reload the embedding model")

  // A subsequent semantic recall reloads the model on demand and ranks by meaning.
  const rec = await engine.semantic({ kind: "recall", topic: "automobile" })
  assert.equal(loads, 2)
  assert.equal(rec.search_mode, "meaning")
  assert.equal(rec.results[0].path, "cars/task-a/task.md")

  // The idle timer is off when <= 0; closing an engine whose index was never opened succeeds cleanly.
  const disabled = engineFor(t, deskRoot, { semantic: "unsupported", modelIdleMs: 0, watch: () => ({ close() {} }) })
  await disabled.lexical({ query: "car" })
  const unopened = createSearchEngine({ deskRoot, semantic: "unsupported", watch: () => ({ close() {} }), cleanup: () => ({ removed: false, bytes: 0 }) })
  await unopened.close()

  // Eviction timer skips if work is still running when it fires.
  let releaseLoad
  const busy = engineFor(t, deskRoot, {
    modelIdleMs: 10,
    watch: () => ({ close() {} }),
    loadModel: () => new Promise((resolve) => { releaseLoad = () => resolve(counter.loadModel({ stateDir: path.join(deskRoot, ".state") })) }),
  })
  await writeFile(deskRoot, "garden/task-c/task.md", GARDEN)
  await busy.reindex()
  await new Promise((resolve) => setTimeout(resolve, 30))
  releaseLoad()
  await busy.settled()
  assert.equal(busy.searchStatus().state, "ready")
})

test("closing a search engine aborts an in-flight model download and does not retain late or post-close loads", async () => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR })

  // 1. Signal-honoring model load aborts immediately on close without recording a model error.
  let seenSignal = null
  const aborting = createSearchEngine({
    deskRoot,
    pauseMs: 0,
    cleanup: () => ({ removed: false, bytes: 0 }),
    watch: () => ({ close() {} }),
    loadModel: ({ signal }) => new Promise((_resolve, reject) => {
      seenSignal = signal
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    }),
  })
  await aborting.reindex()
  await until(() => seenSignal !== null)
  assert.equal(seenSignal.aborted, false)
  await aborting.close()
  assert.equal(seenSignal.aborted, true)
  assert.notEqual(aborting.searchStatus().state, "model_unavailable")

  // 2. A signal-ignoring model load that resolves after close is discarded, and semantic() after close never starts a load.
  let finishLate
  let calls = 0
  const late = createSearchEngine({
    deskRoot,
    pauseMs: 0,
    modelWaitMs: 0,
    cleanup: () => ({ removed: false, bytes: 0 }),
    watch: () => ({ close() {} }),
    loadModel: () => {
      calls += 1
      return new Promise((resolve) => { finishLate = resolve })
    },
  })
  await late.reindex()
  await until(() => typeof finishLate === "function")
  const closing = late.close()
  finishLate({ id: "late", embed: () => new Float32Array(4) })
  await closing
  assert.equal(calls, 1)
  // The post-close recall reopens the exact-word index. Release it before Windows removes the fixture.
  const afterClose = await late.semantic({ kind: "recall", topic: "car" }).finally(() => late.close())
  assert.equal(afterClose.search_mode, "exact_words")
  assert.equal(calls, 1, "a closed engine must never start a new model load")
  assert.equal(existsSync(`${indexDbPath(path.join(deskRoot, ".state"))}-wal`), false, "the last recall left the index open at fixture cleanup")
})

test("the answering thread opens a WAL index with its schema in place and leaves the final checkpoint to the worker", async (t) => {
  const deskRoot = await desk({ "food/task-b/task.md": SOUP })
  const file = indexDbPath(path.join(deskRoot, ".state"))
  const wal = `${file}-wal`
  const observed = {}
  let schemaAtOpen
  const pragma = Database.prototype.pragma
  const close = Database.prototype.close
  t.mock.method(Database.prototype, "pragma", function (sql) {
    if (this.name === file && observed.mode === undefined) {
      observed.mode = this.prepare("PRAGMA journal_mode").pluck().get()
      schemaAtOpen = this.prepare("PRAGMA schema_version").pluck().get()
    }
    return pragma.call(this, sql)
  })
  t.mock.method(Database.prototype, "close", function () {
    close.call(this)
    if (this.name === file) observed.journalAfterForegroundClose = existsSync(wal)
  })
  const engine = engineFor(t, deskRoot, { semantic: "unsupported" })
  await engine.reindex()
  assert.ok(existsSync(wal))
  const completed = await Promise.all([engine.close(), engine.close()].map(async (closing) => {
    await closing
    return existsSync(wal)
  }))
  assert.deepEqual(observed, { mode: "wal", journalAfterForegroundClose: true })
  assert.deepEqual(completed, [false, false], "both shutdowns must wait for the final connection")
  const reopened = new Database(file, { readonly: true })
  try {
    assert.equal(schemaAtOpen, reopened.prepare("PRAGMA schema_version").pluck().get(), "the answering thread had to create the search schema")
    assert.equal(reopened.prepare("SELECT path FROM docs").pluck().get(), "food/task-b/task.md")
  } finally {
    reopened.close()
  }
})

test("concurrent shutdowns both see the failure after the journal worker exits", async (t) => {
  const deskRoot = await desk({ "food/task-b/task.md": SOUP })
  const file = indexDbPath(path.join(deskRoot, ".state"))
  const engine = createSearchEngine({ deskRoot, semantic: "unsupported" })
  await engine.reindex()
  const failure = new Error("foreground close failed")
  const close = Database.prototype.close
  t.mock.method(Database.prototype, "close", function () {
    close.call(this)
    if (this.name === file) throw failure
  })
  const outcomes = await Promise.allSettled([engine.close(), engine.close()])
  assert.deepEqual(outcomes.map(result => result.reason), [failure, failure])
  assert.equal(existsSync(`${file}-wal`), false)
})

for (const retire of ["closing", "discarding"]) {
test(`${retire} a recovered index leaves a replacement database and its journal alone`, async (t) => {
  const deskRoot = await desk({ "food/task-b/task.md": SOUP })
  const file = indexDbPath(path.join(deskRoot, ".state"))
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, "corrupt".repeat(100))
  const engine = engineFor(t, deskRoot, { semantic: "unsupported" })
  const prepare = Database.prototype.prepare
  let handle
  t.mock.method(Database.prototype, "prepare", function (sql) {
    if (this === handle && !this.open) throw Object.assign(new Error("retired index damaged"), { code: "SQLITE_CORRUPT" })
    if (this.name === file) handle = this
    return prepare.call(this, sql)
  })
  await engine.reindex()
  handle.close()
  await fs.rename(file, `${file}.retired`)
  const replacement = new Database(file)
  replacement.pragma("journal_mode = WAL")
  replacement.close()
  // Even reading the replacement's schema opens this WAL and removes it at last close.
  await fs.writeFile(`${file}-wal`, "")
  if (retire === "discarding") assert.equal(engine.searchStatus().index_error, "SQLITE_CORRUPT")
  await engine.close()
  assert.ok(existsSync(file))
  assert.ok(existsSync(`${file}-wal`), "the retiring engine touched the replacement's WAL")
})
}

test("closing a search whose cache disappeared does not recreate the index", async (t) => {
  const deskRoot = await desk({ "food/task-b/task.md": SOUP })
  const stateDir = path.join(deskRoot, ".state", "search", "lane #1")
  const file = indexDbPath(stateDir)
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", stateDir, linkedWorktree: true })
  const prepare = Database.prototype.prepare
  let handle
  t.mock.method(Database.prototype, "prepare", function (sql) {
    if (this.name === file) handle = this
    return prepare.call(this, sql)
  })
  await engine.reindex()
  // Windows requires an open file to be released before it can be removed.
  handle.close()
  await fs.rm(file)
  await engine.close()
  assert.equal(existsSync(file), false)
})

test("sessions on a desk share one index file: a later one rereads only what changed since, and starting together is harmless", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": SOUP, "garden/task-c/task.md": GARDEN })
  const quiet = { semantic: "unsupported", watch: () => ({ close() {} }) }
  const paths = async (engine, query) => (await engine.lexical({ query })).results.map((result) => result.path)

  const together = Array.from({ length: 4 }, () => engineFor(t, deskRoot, quiet))
  for (const found of await Promise.all(together.map((engine) => paths(engine, "soup")))) assert.deepEqual(found, ["food/task-b/task.md"])
  const db = openDb(deskRoot)
  t.after(() => closeDb(db))
  assert.equal(db.prepare("SELECT COUNT(*) FROM docs").pluck().get(), 3)
  assert.equal(db.prepare("SELECT COUNT(*) FROM chunks").pluck().get(), db.prepare("SELECT COUNT(DISTINCT doc_id || '/' || chunk_index) FROM chunks").pluck().get())

  await writeFile(deskRoot, "food/task-b/task.md", SOUP.replace(/soup/giu, "goulash"))
  await fs.rm(path.join(deskRoot, "garden/task-c/task.md"))
  const read = []
  const originalReadFile = fs.readFile
  t.mock.method(fs, "readFile", function (file, ...args) {
    if (String(file).endsWith("task.md")) read.push(path.relative(deskRoot, file))
    return originalReadFile.call(this, file, ...args)
  })
  const later = engineFor(t, deskRoot, quiet)
  assert.deepEqual(await paths(later, "goulash"), ["food/task-b/task.md"])
  assert.deepEqual(read, [path.join("food", "task-b", "task.md")], "only the changed file is read")
  assert.equal(db.prepare("SELECT COUNT(*) FROM docs").pluck().get(), 2, "the deleted file left the index")
  assert.deepEqual(await paths(together[0], "goulash"), ["food/task-b/task.md"], "a session already running answers from the same index")
})

test("a damaged index file is built again from the desk's files, before a session opens it or while it is in use", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": SOUP })
  const stateDir = path.join(deskRoot, ".state")
  await fs.mkdir(stateDir, { recursive: true })
  await fs.writeFile(indexDbPath(stateDir), "not a database, but long enough to be read as one".repeat(100))
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  const soup = async () => (await engine.lexical({ query: "soup" })).results.map((result) => result.path)
  assert.deepEqual(await soup(), ["food/task-b/task.md"])

  const prepare = Database.prototype.prepare
  let damaged = true
  t.mock.method(Database.prototype, "prepare", function (sql, ...args) {
    if (damaged && this.name === indexDbPath(stateDir)) {
      damaged = false
      throw Object.assign(new Error("database disk image is malformed"), { code: "SQLITE_CORRUPT" })
    }
    return prepare.call(this, sql, ...args)
  })
  assert.deepEqual(await soup(), ["food/task-b/task.md"], "answered from the files")
  assert.equal(engine.searchStatus().index_error, "SQLITE_CORRUPT")
  assert.equal(existsSync(indexDbPath(stateDir)), false, "the engine still recognizes its own reopened index")
  assert.deepEqual(await soup(), ["food/task-b/task.md"], "answered from the index built again")
  assert.equal(engine.searchStatus().state, "exact_words_only")
})

test("a session that cannot write the desk's state folder keeps its own index in memory", async (t) => {
  const deskRoot = await desk({ "food/task-b/task.md": SOUP })
  await fs.mkdir(indexDbPath(path.join(deskRoot, ".state")), { recursive: true })
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  assert.deepEqual((await engine.lexical({ query: "soup" })).results.map((result) => result.path), ["food/task-b/task.md"])

  // An index another session made, in a folder this one may only read.
  const shared = await desk({ "food/task-b/task.md": SOUP })
  const readOnly = engineFor(t, shared, { semantic: "unsupported", watch: () => ({ close() {} }) })
  await readOnly.lexical({ query: "soup" })
  const exec = Database.prototype.exec
  t.mock.method(Database.prototype, "exec", function (sql) {
    if (sql === "BEGIN IMMEDIATE" && this.name !== ":memory:") throw Object.assign(new Error("attempt to write a readonly database"), { code: "SQLITE_READONLY" })
    return exec.call(this, sql)
  })
  await writeFile(shared, "food/task-b/task.md", SOUP.replace(/soup/giu, "goulash"))
  readOnly.noteChange("food/task-b/task.md")
  assert.deepEqual((await readOnly.lexical({ query: "goulash" })).results.map((result) => result.path), ["food/task-b/task.md"])
})

test("while another session writes, a write waits its turn without blocking the server, and rereads only the changed file", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": SOUP })
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  await engine.lexical({ query: "soup" })
  const other = openDb(deskRoot)
  t.after(() => closeDb(other))
  other.exec("BEGIN IMMEDIATE")
  await writeFile(deskRoot, "food/task-b/task.md", SOUP.replace(/soup/giu, "goulash"))
  engine.noteChange("food/task-b/task.md")
  let turns = 0
  const timer = setInterval(() => { turns += 1; if (turns === 20) other.exec("COMMIT") }, 5)
  t.after(() => clearInterval(timer))
  assert.deepEqual((await engine.lexical({ query: "goulash" })).results.map((result) => result.path), ["food/task-b/task.md"])
  assert.ok(turns >= 20, "the event loop kept running while the write waited")
  assert.equal(engine.searchStatus().state, "exact_words_only", "waiting is not a failure")
})

test("damaged vectors leave the shared index alone: searches and recall answer by exact words", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": SOUP })
  const engine = engineFor(t, deskRoot, countingModel())
  await engine.reindex()
  await engine.settled()
  const inode = async () => (await fs.stat(indexDbPath(path.join(deskRoot, ".state")))).ino
  const before = await inode()
  const vectors = new Database(path.join(deskRoot, ".state", "desk-vectors.sqlite"))
  vectors.exec("DROP TABLE vectors")
  vectors.close()
  engine.noteChange("food/task-b/task.md")
  assert.deepEqual((await engine.lexical({ query: "soup" })).results.map((result) => result.path), ["food/task-b/task.md"])
  assert.equal((await engine.semantic({ kind: "recall", topic: "soup" })).results[0].path, "food/task-b/task.md")
  await engine.settled()
  assert.equal(await inode(), before)
  assert.equal(engine.searchStatus().sections_ready, 0)
})

test("a vectors file damaged from its first byte while open is replaced, and the shared index stays", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": SOUP })
  const engine = engineFor(t, deskRoot, countingModel())
  await engine.reindex()
  await engine.settled()
  const index = indexDbPath(path.join(deskRoot, ".state"))
  const before = (await fs.stat(index)).ino
  const file = path.join(deskRoot, ".state", "desk-vectors.sqlite")
  const other = new Database(file)
  other.pragma("wal_checkpoint(TRUNCATE)")
  other.exec("CREATE TABLE touched (x)")
  other.pragma("wal_checkpoint(TRUNCATE)")
  other.close()
  const handle = await fs.open(file, "r+")
  await handle.write(Buffer.alloc((await handle.stat()).size, "garbage "), 0)
  await handle.close()
  await engine.semantic({ kind: "recall", topic: "soup" })
  await engine.settled()
  assert.equal((await engine.semantic({ kind: "recall", topic: "soup" })).search_mode, "meaning")
  assert.equal((await fs.stat(index)).ino, before)
})

test("an index that fails while recall waits for the model, or during a refresh, is rebuilt before it is used", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/notes.md": "# Soup\n\nBarley soup.\n" })
  assert.equal(spawnSync("git", ["init", "-q", deskRoot]).status, 0)
  let release
  const engine = engineFor(t, deskRoot, { modelWaitMs: 60_000, watch: () => ({ close() {} }), loadModel: () => new Promise((resolve) => { release = resolve }) })
  await engine.lexical({ query: "soup" })
  let onPrepare = () => {}
  const prepare = Database.prototype.prepare
  t.mock.method(Database.prototype, "prepare", function (sql, ...args) {
    onPrepare(sql)
    return prepare.call(this, sql, ...args)
  })
  const failOnce = (start) => (sql) => {
    if (!sql.startsWith(start)) return
    onPrepare = () => {}
    throw Object.assign(new Error("database disk image is malformed"), { code: "SQLITE_CORRUPT" })
  }

  const recall = engine.semantic({ kind: "recall", topic: "soup" })
  await until(() => release !== undefined)
  onPrepare = failOnce("SELECT path, hash, ")
  engine.noteChange("food/task-b/notes.md")
  assert.equal((await engine.lexical({ query: "soup" })).results.length, 1)
  release(null)
  assert.deepEqual((await recall).results.map((result) => result.path), ["food/task-b/notes.md"])

  // Status finds the damage while a full refresh, its reading done, asks Git for dates.
  let status
  onPrepare = (sql) => {
    if (sql.startsWith("DELETE FROM docs")) setImmediate(() => {
      onPrepare = failOnce("SELECT COUNT(DISTINCT text_hash)")
      status = engine.searchStatus()
    })
  }
  engine.noteChange(".gitignore")
  assert.equal((await engine.lexical({ query: "soup" })).results.length, 1)
  assert.equal(status.state, "index_unavailable")
  assert.notEqual(engine.searchStatus().state, "index_unavailable")
  release(null)
})

test("sections saved to a vectors file that is replaced during the pass are embedded again", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR, "food/task-b/task.md": SOUP })
  const model = countingModel()
  let damage = null
  const iterate = StatementSync.prototype.iterate
  const engine = engineFor(t, deskRoot, { ...model, batchSize: 1, loadModel: async (options) => {
    const loaded = await model.loadModel(options)
    // The first check after a save finds the damage.
    return { ...loaded, embed: (text) => { damage ??= Object.assign(new Error("database disk image is malformed"), { code: "ERR_SQLITE_ERROR", errcode: 11 }); return loaded.embed(text) } }
  } })
  t.mock.method(StatementSync.prototype, "iterate", function (...args) {
    if (damage instanceof Error && this.sourceSQL.startsWith("SELECT text_hash FROM vectors")) {
      const error = damage
      damage = false
      throw error
    }
    return iterate.apply(this, args)
  })
  await engine.reindex()
  await engine.settled()
  assert.equal(damage, false)
  assert.equal(engine.searchStatus().state, "ready")
})

test("an index that cannot be opened for now is answered from the files; a fault in Desk's own SQL is thrown", async (t) => {
  const deskRoot = await desk({ "food/task-b/task.md": SOUP })
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  const exec = Database.prototype.exec
  const busy = t.mock.method(Database.prototype, "exec", function (sql) {
    if (sql.includes("CREATE TABLE") && this.name !== ":memory:") throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
    return exec.call(this, sql)
  })
  assert.equal((await engine.lexical({ query: "soup" })).results.length, 1)
  assert.equal(engine.searchStatus().index_error, "SQLITE_BUSY")
  busy.mock.restore()
  assert.equal((await engine.lexical({ query: "soup" })).results.length, 1)
  assert.equal(engine.searchStatus().state, "exact_words_only")

  const fault = Object.assign(new Error("no such column"), { code: "SQLITE_ERROR" })
  t.mock.method(Database.prototype, "prepare", () => { throw fault })
  assert.throws(() => engine.searchStatus(), fault)
})

test("Git already ignores .state/ when the index file appears in it", async (t) => {
  const deskRoot = await desk({ "cars/task-a/task.md": CAR })
  assert.equal(spawnSync("git", ["init", "-q", deskRoot]).status, 0)
  const engine = engineFor(t, deskRoot, { semantic: "unsupported" })
  const searching = engine.lexical({ kind: "search", query: "car" })
  await until(() => existsSync(indexDbPath(path.join(deskRoot, ".state"))))
  assert.match(await fs.readFile(path.join(deskRoot, ".git/info/exclude"), "utf8"), /^\.state\/$/mu)
  await searching
})

for (const warm of [false, true]) {
test(`on a desk read for the first time${warm ? " in the background" : ""}, a search outside the archive answers before the archive is in`, async (t) => {
  const files = { "food/task-a/task.md": SOUP }
  for (let i = 0; i < 120; i++) files[`food/_archive/old-${i}/task.md`] = SOUP
  const engine = engineFor(t, await desk(files), { semantic: "unsupported" })
  if (warm) engine.warm()
  const answered = []
  const search = (scope) => engine.lexical({ query: "soup", scope, limit: 50 }).then(({ results }) => { answered.push([scope, results.length]) })
  await Promise.all([search("all"), search("active"), search(undefined)])
  // The two outside the archive may answer in either order.
  assert.deepEqual(answered.map(([, found]) => found), [1, 1, 50])
})
}

test("a search finds what was saved while the desk is still being read for the first time, without waiting for the archive", async (t) => {
  const files = { "food/task-a/task.md": SOUP }
  for (let i = 0; i < 120; i++) files[`food/_archive/old-${i}/task.md`] = SOUP
  const deskRoot = await desk(files)
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  let archiveIn = false
  const everything = engine.lexical({ query: "soup", scope: "all" }).then(() => { archiveIn = true })
  await engine.lexical({ query: "soup" })
  await writeFile(deskRoot, "garden/task-b/task.md", GARDEN)
  engine.noteChange("garden/task-b/task.md")
  // The watcher names archived files too.
  for (const rel of Object.keys(files)) engine.noteChange(rel)
  const { results } = await engine.lexical({ query: "flowers" })
  assert.deepEqual([results.map((r) => r.path), archiveIn], [["garden/task-b/task.md"], false])
  await everything
})

test("searches joining a full refresh find the archived task without another pass when nothing changed", async (t) => {
  const file = "food/_archive/old/task.md"
  const deskRoot = await desk({ [file]: SOUP })
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  const reading = holdRead(t, path.join(deskRoot, file))
  const refresh = engine.reindex()
  await reading.started
  const visits = t.mock.method(fs, "readdir")
  const searches = ["archived", "all"].map((scope) => engine.lexical({ query: "soup", scope }))
  reading.resume()
  await refresh
  const answers = await Promise.all(searches)
  assert.deepEqual(answers.map(({ results }) => results.map((r) => r.path)), [[file], [file]])
  assert.ok(!visits.mock.calls.some((call) => call.arguments[0] === deskRoot))
})

test("searches sent together while a refresh runs all find what was saved after that refresh began", async (t) => {
  const deskRoot = await desk({ "food/task-a/task.md": SOUP })
  const engine = engineFor(t, deskRoot, { semantic: "unsupported", watch: () => ({ close() {} }) })
  await engine.reindex()
  engine.noteChange("food/task-a/task.md")
  const running = engine.lexical({ query: "soup" })
  await writeFile(deskRoot, "garden/task-b/task.md", GARDEN)
  engine.noteChange("garden/task-b/task.md")
  const searches = await Promise.all(["all", "active", "all", "active"].map((scope) => engine.lexical({ query: "flowers", scope })))
  assert.deepEqual(searches.map(({ results }) => results.map((r) => r.path)), Array(4).fill(["garden/task-b/task.md"]))
  await running
})

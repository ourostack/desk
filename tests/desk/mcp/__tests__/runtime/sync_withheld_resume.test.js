import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { bare, commitFiles, git, instantClock, mkCrewFixture, prPublicationServer } from "./_admission_isolation_helpers.js"

const html = "desks/alice/track-a/card/preview.html"
const second = "desks/alice/track-a/card/draft.txt"
const note = "desks/alice/track-a/card/notes.md"
const remoteNote = "desks/bob/track-b/good-task/shared.md"
const env = process.env

async function world({ crew, prPolicy }) {
  const fixture = await mkCrewFixture({ crew, prPolicy })
  const { desk, origin } = fixture
  const server = prPolicy ? prPublicationServer(fixture) : null
  const gitSpawn = server?.spawnGit ?? spawnSync
  const read = () => readSyncStatus({ root: desk, env })
  const run = (spawnGit = gitSpawn) => runPushWorker({
    root: desk, env, spawnGit, clock: instantClock, publicationClock: server?.clock,
    debounceMs: 0, retryDelaysMs: [], fileProblem() {},
  })
  const save = async (files, subject) => {
    const id = await commitFiles(desk, files, subject)
    recordToolCommit(desk, env, id)
    return id
  }
  const first = await save({ [html]: "one\n", [note]: "first note\n" }, "save one")
  assert.equal((await run()).result, "blocked")
  const older = read()
  assert.deepEqual(older.quarantine.withheld_commits, [first])
  const onOrigin = (file) => bare(origin, ["show", `main:${file}`])
  return { ...fixture, read, run, save, gitSpawn, first, older, onOrigin }
}

for (const [mode, config] of [
  ["direct", { crew: false, prPolicy: false }],
  ["Crew direct", { crew: true, prPolicy: false }],
  ["Crew PR", { crew: true, prPolicy: true }],
]) {
  for (const stop of ["before recording", "after recording"]) {
    test(`${mode}: send the newer withheld edit once when the old worker stops ${stop}`, async () => {
      const w = await world(config)
      const { desk, origin } = w
      await w.save({ [html]: "two\n" }, "save two")
      const newerHead = await w.save({ [note]: "second note\n" }, "save the surrounding note")
      assert.equal((await w.run()).result, "blocked")
      const { pending_isolations: _receipts, ...newer } = w.read()
      assert.equal(w.onOrigin(note), "second note\n")

      // Re-create the older worker's captured input. The newer worker's actual
      // checkpoint can be written either during the older send or after it records.
      updateSyncStatus(desk, env, w.older)
      git(desk, ["update-ref", "refs/heads/main", w.first, newerHead])
      w.setGuardConfig({ allowHtml: true })
      let sending = false
      const stopped = new Error("stop the old worker")
      await assert.rejects(w.run((cmd, args, opts) => {
        if (cmd === "git") {
          if (sending && stop === "before recording" && args.includes("update-ref") && args.includes("refs/remotes/origin/main")) throw stopped
          if (sending && stop === "after recording" && w.read().delivered?.includes(w.first)) {
            updateSyncStatus(desk, env, newer)
            throw stopped
          }
          if (!sending && args.includes("push") && !args.includes("--dry-run")) {
            sending = true
            git(desk, ["update-ref", "refs/heads/main", newerHead, w.first])
            if (stop === "before recording") updateSyncStatus(desk, env, newer)
          }
        }
        return w.gitSpawn(cmd, args, opts)
      }), (error) => error === stopped)

      assert.equal(w.onOrigin(html), "one\n")
      assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), newerHead)
      const oldTip = bare(origin, ["rev-parse", "main"]).trim()
      git(w.elsewhere, ["pull", "-q", "--ff-only"])
      await commitFiles(w.elsewhere, { [remoteNote]: "independent note\n" }, "save from elsewhere")
      git(w.elsewhere, ["push", "-q", "origin", "HEAD:main"])
      const resumed = await w.run()
      assert.equal(resumed.result, "ok", JSON.stringify(resumed))
      assert.equal(w.onOrigin(html), "two\n")
      assert.equal(w.onOrigin(note), "second note\n")
      assert.equal(w.onOrigin(remoteNote), "independent note\n")
      const newTip = bare(origin, ["rev-parse", "main"]).trim()
      assert.equal(bare(origin, ["rev-list", "--count", `${oldTip}..${newTip}`, "--", html]).trim(), "1")
      await w.run()
      assert.equal(bare(origin, ["rev-parse", "main"]).trim(), newTip)
      assert.equal(w.read().quarantine, null)
    })
  }

  test("a genuinely different upstream version of a withheld file remains a conflict", async () => {
    const w = await world({ crew: true, prPolicy: true })
    await w.save({ [html]: "two\n", [note]: "second note\n" }, "save two")
    assert.equal((await w.run()).result, "blocked")
    git(w.elsewhere, ["pull", "-q", "--ff-only"])
    await commitFiles(w.elsewhere, { [html]: "from elsewhere\n" }, "edit from elsewhere")
    git(w.elsewhere, ["push", "-q", "origin", "HEAD:main"])
    const tip = bare(w.origin, ["rev-parse", "main"]).trim()
    w.setGuardConfig({ allowHtml: true })
    const resumed = await w.run()
    assert.equal(resumed.reason, "conflict")
    assert.equal(w.onOrigin(html), "from elsewhere\n")
    assert.equal(git(w.desk, ["show", `HEAD:${html}`]), "two\n")
    assert.equal(bare(w.origin, ["rev-parse", "main"]).trim(), tip)
  })

  test(`${mode}: count only saves with files still withheld`, async () => {
    const w = await world(config)
    w.setGuardConfig({ allowHtml: true })
    const id = await w.save({ [second]: "FORBIDDEN_CONTENT_MARKER\n" }, "withhold the next file")
    assert.equal((await w.run()).result, "blocked")
    assert.equal(w.onOrigin(html), "one\n")
    assert.deepEqual(w.read().quarantine.withheld_commits, [id])
    assert.equal(w.read().unpushed, 1)
  })
}

// Moving a task whose log has waiting entries, drafts, or a file saying which chat wrote them. Why the entries wait: see deferred_log_then_archive.test.js.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { commitDeskLogLocally } from "../../../../../plugins/desk/mcp/src/tools/task-log.js"
import { recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { deferredEnv, git, dirty, fixture, update, archive, seed, rename, ARCHIVED, ordinaryEnv, CHAT, placeFiles, draftLog } from "./_deferred_log_helpers.js"

for (const draft of [true, false]) test(`a deferred move first commits Desk's waiting entries, ${draft ? "and refuses while a draft is there" : "and only those"}`, async () => {
  const { root } = await fixture(["other"])
  const log = path.join(root, "track/existing/log.md")
  seed(root, "seed\n")
  if (draft) appendFileSync(log, "hand-written draft\n")
  // Entries that wait: logged while publication was not deferred.
  for (const [i, slug] of ["other", "existing", "existing"].entries()) {
    assert.equal((await update(root, { slug, log: `Note for ${slug}.` }, { ...process.env, DESK_PUBLICATION: "" })).commit, "queued")
    // One entry staged and the next not, as an interrupted save leaves them.
    if (i === 1 && !draft) git(root, ["add", "track/existing/log.md"])
  }
  if (draft) await assert.rejects(rename(root), { code: "move_commit_or_finish_that_work" })
  else await rename(root)
  const committed = git(root, ["show", `HEAD:track/${draft ? "existing" : "renamed"}/log.md`])
  assert.equal(committed.match(/Note for existing\./gu).length, 2)
  assert.doesNotMatch(committed, /draft/u)
  assert.notEqual(dirty(root, "track/other/log.md"), "", "the other task's entry still waits")
})

for (const inStore of [true, false]) test(`commitDeskLogLocally commits only the one log's recorded entries, with deferral ${inStore ? "already in force" : "passed in"}`, async () => {
  const { root, origin, originHead } = await fixture(["other"])
  for (const slug of ["existing", "other"]) {
    recordLogEntry(root, `track/${slug}/log.md`, ["entry\n"])
    writeFileSync(path.join(root, `track/${slug}/log.md`), "entry\n")
  }
  const commit = (...env) => commitDeskLogLocally(root, "track/existing/log.md", spawnSync, ...env)
  // The first form leaves `env` out, as a caller inside a deferred call may.
  assert.equal(inStore ? withPublicationMode(deferredEnv, () => commit()) : commit(deferredEnv), true)
  assert.equal(git(root, ["show", "HEAD:track/existing/log.md"]), "entry")
  assert.notEqual(dirty(root, "track/other/log.md"), "", "the other log still waits")
  assert.equal(git(origin, ["rev-parse", "HEAD"]), originHead, "nothing was pushed")
})

test("a deferred entry's commit holds the file that says which chat wrote it, so the session can archive", async () => {
  const { root } = await fixture(["other"])
  await update(root, { slug: "other", log: "Waits." }, { ...ordinaryEnv, COPILOT_AGENT_SESSION_ID: CHAT })
  assert.equal((await update(root, { log: "Desk note." }, { ...deferredEnv, COPILOT_AGENT_SESSION_ID: CHAT })).commit, "committed")
  const [place] = await placeFiles(root)
  assert.deepEqual(git(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).split("\n").sort(), [`track/existing/${place}`, "track/existing/log.md"].sort())
  assert.ok(ARCHIVED.has((await archive(root)).status))
})

for (const env of [ordinaryEnv, deferredEnv]) test(`a move${env === deferredEnv ? " with publication deferred" : ""} commits nothing when somebody changed the file that says which chat wrote Desk's entry`, async () => {
  const { root } = await fixture()
  assert.equal((await update(root, { log: "Desk note." }, { ...ordinaryEnv, COPILOT_AGENT_SESSION_ID: CHAT })).commit, "queued")
  const [place] = await placeFiles(root)
  await fs.writeFile(path.join(root, "track/existing", place), "somebody's text\n")
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, env), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.equal(readFileSync(path.join(root, "track/existing", place), "utf8"), "somebody's text\n")
})

for (const env of [ordinaryEnv, deferredEnv]) test(`a move${env === deferredEnv ? " with publication deferred" : ""} commits nothing while Git ignores the file that says which chat wrote Desk's entry`, async () => {
  const { root } = await fixture()
  await fs.appendFile(path.join(root, ".git/info/exclude"), ".desk-place-log-*\n")
  assert.equal((await update(root, { log: "Desk note." }, { ...env, COPILOT_AGENT_SESSION_ID: CHAT })).commit, "queued")
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, env), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  // Once the rule is gone, both go along.
  await fs.writeFile(path.join(root, ".git/info/exclude"), "")
  await rename(root, env)
  const [place] = (await fs.readdir(path.join(root, "track/renamed"))).filter((name) => name.startsWith(".desk-place-log-"))
  assert.match(git(root, ["show", "HEAD:track/renamed/log.md"]), /Desk note\./u)
  assert.ok(git(root, ["show", `HEAD:track/renamed/${place}`]))
})

for (const env of [ordinaryEnv, deferredEnv]) test(`a move${env === deferredEnv ? " with publication deferred" : ""} refuses a staged log too while Git ignores the file that says which chat wrote it`, async () => {
  const { root } = await fixture()
  await fs.appendFile(path.join(root, ".git/info/exclude"), ".desk-place-log-*\n")
  await update(root, { log: "Desk note." }, { ...env, COPILOT_AGENT_SESSION_ID: CHAT })
  git(root, ["add", "track/existing/log.md"])
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, env), (error) => error.code === "move_commit_or_finish_that_work" && /let Git track `\.desk-place-log-\*` files there/u.test(error.message))
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  await moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed", allow_dirty: true }, schedulePush() {}, env })
  assert.match(git(root, ["show", "HEAD:track/renamed/log.md"]), /Desk note\./u)
})

test("a deferred entry on a detached checkout stays queued, committing nothing", async () => {
  const { root } = await fixture()
  git(root, ["checkout", "-q", "--detach", "HEAD"])
  const head = git(root, ["rev-parse", "HEAD"])
  assert.equal((await update(root, { log: "Desk note." })).commit, "queued")
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.notEqual(dirty(root, "track/existing/log.md"), "", "the entry is left for a later session")
})

for (const env of [deferredEnv, process.env]) for (const [draft, staged] of [["a staged", true], ["an unstaged", false]]) test(`a move${env === deferredEnv ? " with publication deferred" : ""} never commits ${draft} draft that was in the log before Desk's entry`, async () => {
  const { root } = await fixture()
  const log = path.join(root, "track/existing/log.md")
  await fs.writeFile(log, "# Log\n\nseed\n")
  git(root, ["add", "."])
  git(root, ["commit", "-q", "-m", "seed log"])
  await fs.appendFile(log, "\nA person's draft.\n")
  if (staged) git(root, ["add", "."])
  // With publication deferred, Desk's entry is committed at once, on its own.
  assert.equal((await update(root, { log: "Desk entry." }, env)).commit, env === deferredEnv ? "committed" : "queued")
  assert.doesNotMatch(git(root, ["show", "HEAD:track/existing/log.md"]), /person's draft/u)
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, env), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.match(readFileSync(log, "utf8"), /person's draft[\s\S]*Desk entry/u)
})

for (const [when, prepare] of [
  ["Desk's entry and the draft are both staged", async (root, draft) => { draft(); await update(root, { log: "Desk entry." }, process.env) }],
  ["the draft was staged after Desk's entry was committed", async (root, draft) => { await update(root, { log: "Desk entry." }, deferredEnv); draft() }],
  ["Desk wrote no entry", async (root, draft) => draft()],
]) test(`a move never commits a staged draft when ${when}`, async () => {
  const { root } = await fixture()
  const { log, draft } = await draftLog(root)
  await prepare(root, draft)
  git(root, ["add", "."])
  const head = git(root, ["rev-parse", "HEAD"])
  await assert.rejects(rename(root, deferredEnv), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.match(readFileSync(log, "utf8"), /person's draft/u)
})

for (const [when, between] of [["still waiting", () => {}], ["already committed by the worker", (root) => assert.equal(commitWaitingLogs(root), "committed")]]) test(`a move keeps a draft that is only staged, with Desk's entry ${when}`, async () => {
  const { root } = await fixture()
  const { log, draft } = await draftLog(root)
  draft()
  git(root, ["add", "."])
  await fs.writeFile(log, "# Log\n\nseed\n")
  assert.equal((await update(root, { log: "Desk entry." }, ordinaryEnv)).commit, "queued")
  between(root)
  const [head, staged, file] = [git(root, ["rev-parse", "HEAD"]), git(root, ["show", ":track/existing/log.md"]), readFileSync(log, "utf8")]
  assert.match(staged, /person's draft/u)
  assert.doesNotMatch(file, /person's draft/u)
  await assert.rejects(rename(root, ordinaryEnv), (error) => error.code === "move_commit_or_finish_that_work" && /Add the staged change in track\/existing\/log\.md to the file, or unstage it/u.test(error.message))
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.equal(git(root, ["show", ":track/existing/log.md"]), staged)
  assert.equal(readFileSync(log, "utf8"), file)
})

for (const [what, block] of [["Desk recorded", () => {}], ["Desk couldn't record", (root) => writeFileSync(path.join(root, ".git/desk-log-entries"), "")]]) test(`a move with publication deferred keeps a draft that is only staged, after an entry ${what}`, async () => {
  const { root } = await fixture()
  const { log, draft } = await draftLog(root)
  draft()
  git(root, ["add", "."])
  await fs.writeFile(log, "# Log\n\nseed\n")
  block(root)
  await update(root, { log: "Desk entry." }, deferredEnv)
  await assert.rejects(rename(root, deferredEnv), { code: "move_commit_or_finish_that_work" })
  assert.match(git(root, ["show", ":track/existing/log.md"]), /person's draft/u)
  assert.doesNotMatch(git(root, ["show", "HEAD:track/existing/log.md"]), /person's draft/u)
  assert.match(readFileSync(log, "utf8"), /Desk entry/u)
})

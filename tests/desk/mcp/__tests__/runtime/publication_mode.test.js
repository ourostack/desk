import { test } from "node:test"
import assert from "node:assert/strict"
import { mkTempRoot } from "../_temp_roots.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { sharedWrite } from "../../../../../plugins/desk/mcp/src/tools/shared-write.js"
import { applyPublicationMode, publicationArgs, publicationDeferred, PUBLICATION_ENV, withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"
import { schedulePush } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { parseArgs } from "../../../../../plugins/desk/mcp/index.js"
import { runBootCli } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { runSessionSyncCli } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { commitFailure, commitRoute, heldFileRouteFor, pullRequestRoute, retryRoute, unfinishedNext } from "../../../../../plugins/desk/mcp/src/util/route-around.js"

const io = { stdout: { write() { return true } }, stderr: { write() { return true } } }

test("only the launch argument defers publication; an inherited variable is cleared", () => {
  const env = {}
  applyPublicationMode(parseArgs(["--root", "/made-up/desk", "--publication", "deferred"]), env)
  assert.equal(env[PUBLICATION_ENV], "deferred")
  assert.equal(publicationDeferred(env), true)
  for (const argv of [["--root", "/made-up/desk"], ["--publication", "later"], ["--publication"]]) {
    const inherited = { [PUBLICATION_ENV]: "deferred" }
    applyPublicationMode(parseArgs(argv), inherited)
    assert.equal(PUBLICATION_ENV in inherited, false, JSON.stringify(argv))
    assert.equal(publicationDeferred(inherited), false)
  }
})

test("a deferred server commits without starting the push worker; otherwise the worker is scheduled", () => {
  const spawned = []
  const spawnWorker = (options) => spawned.push(options.root)
  schedulePush({ root: "/made-up/deferred", env: { [PUBLICATION_ENV]: "deferred" }, spawnWorker })
  assert.deepEqual(spawned, [])
  schedulePush({ root: "/made-up/ordinary", env: {}, spawnWorker })
  assert.deepEqual(spawned, ["/made-up/ordinary"])
})

test("overlapping tool calls keep their own launch decisions across awaits", async () => {
  const started = []
  const write = (root, env) => withPublicationMode(env, async () => {
    await Promise.resolve()
    schedulePush({ root, spawnWorker: () => started.push(root) })
  })
  await Promise.all([write("/made-up/deferred", { [PUBLICATION_ENV]: "deferred" }), write("/made-up/ordinary", {})])
  assert.deepEqual(started, ["/made-up/ordinary"])
})

test("a deferred server hands the mode to the children it starts; an ordinary one hands nothing", () => {
  assert.deepEqual(publicationArgs({ [PUBLICATION_ENV]: "deferred" }), ["--publication", "deferred"])
  assert.deepEqual(publicationArgs({}), [])
})

for (const [name, input] of [
  ["note", { to: "bo", subject: "Review", body: "Please check the draft." }],
  ["lesson_add", { scope: "team", topic: "Build", body: "Test locally.", source: "Team, 2026-10-10" }],
]) {
  test(`deferred ${name} refuses before looking up a shared repository`, async () => {
    const deskRoot = await mkTempRoot("deferred-shared-")
    const env = { [PUBLICATION_ENV]: "deferred" }
    const reply = await callTool({ name, deskRoot, person: "alex", input, env })
    assert.equal(reply.isError, true)
    assert.equal(JSON.parse(reply.content[0].text).code, "deferred_shared_write", name)
  })
}

test("a deferred shared write never starts Git or asks GitHub for an account", async () => {
  const tmpRoot = await mkTempRoot("deferred-write-")
  const unexpected = () => assert.fail("started a shared write")
  await assert.rejects(withPublicationMode({ [PUBLICATION_ENV]: "deferred" }, () => sharedWrite({
    tmpRoot, tmpPrefix: "shared-", spawnGit: unexpected, chooseAccount: unexpected, gh: unexpected,
  })), { code: "deferred_shared_write" })
})

test("deferred recovery holds routes that would publish or dispatch another tool", () => {
  const routes = withPublicationMode({ [PUBLICATION_ENV]: "deferred" }, () => [
    commitRoute({ root: "/isolated", paths: ["log.md"], archiveRetry: {} }),
    heldFileRouteFor({ dir: "/isolated", names: ["notes.md"] }),
    commitFailure({ committed: { beforePush: { head: "a".repeat(40) } } }).route_around,
    commitFailure({ committed: { publication: "a".repeat(40), recoverable: true } }).route_around,
    pullRequestRoute("https://github.example/team/desk/pull/1"),
    retryRoute({ tool: "note", landed: { argv: ["gh", "pr", "view"] } }),
  ])
  for (const route of routes) {
    assert.match(unfinishedNext(route, "route_around"), /isolated checkout/u)
    assert.equal(route.steps.some(step => step.tool || step.argv), false)
    assert.equal(route.published_when, undefined)
  }
})

test("session start and session sync set the mode from their own arguments, never from an inherited variable", async () => {
  const boot = { [PUBLICATION_ENV]: "deferred" }
  await runBootCli({ argv: ["--json"], env: boot, io, bootFn: async () => ({ boot_complete: true, status: "ready" }) })
  assert.equal(PUBLICATION_ENV in boot, false)
  const seen = []
  const syncFn = async ({ env }) => { seen.push(env[PUBLICATION_ENV]); return {} }
  await runSessionSyncCli({ argv: ["--root", "/made-up/desk"], env: { [PUBLICATION_ENV]: "deferred" }, io, syncFn })
  await runSessionSyncCli({ argv: ["--root", "/made-up/desk", "--publication", "deferred"], env: {}, io, syncFn })
  assert.deepEqual(seen, [undefined, "deferred"])
})

import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { removeTree } from "../_remove_tree.js"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { briefOf, launchUnworked, readUnworked, unworkedLines } from "../../../../../plugins/desk/mcp/src/runtime/unworked.js"

const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const HOUR = 3_600_000
const put = (file, text) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); return file }
const lines = (...events) => events.map((event) => JSON.stringify(event)).join("\n")
const says = (content, more = {}) => ({ type: "user", message: { content }, ...more })
const issue = (repo, number, more = {}) => ({ number, title: `issue ${number}`, authorAssociation: "MEMBER", author: { __typename: "User" }, repository: { nameWithOwner: repo }, labels: { nodes: [] }, closedByPullRequestsReferences: { nodes: [] }, ...more })
const pull = (repo, number, body, more = {}) => ({ url: `https://github.com/${repo}/pull/${number}`, title: "a change", body, headRefName: "x", repository: { nameWithOwner: repo }, ...more })
const tree = (name, more = {}) => ({ path: `/w/${name}`, displayName: name, branch: `refs/heads/${name}`, comment: "", createdAt: 0, agents: [], repo: "tool", ...more })

/** A desk, a home folder and the programs a pass runs, each answering from plain data. */
function world({ worktrees = [], issues = [], pulls = [], orca = true, onCall = () => undefined } = {}) {
  const desk = scratch("uw-desk-")
  const home = scratch("uw-home-")
  const calls = []
  const answer = (out) => ({ status: 0, stdout: JSON.stringify(out) })
  const w = {
    desk, home, calls, now: Date.now(), worktrees, issues, pulls,
    card: (id, { status = "processing", body = "\n**Next step:** build it\n", repo = null } = {}) => put(path.join(desk, id, "task.md"), `---\nstatus: ${status}\n${repo ? `repos:\n  - name: ${repo}\n    url: 'https://github.com/${repo}'\n` : ""}---\n${body}`),
    track: (name, status, scope) => put(path.join(desk, name, "track.md"), `---\nstatus: ${status}\nscope: ${scope}\n---\n`),
    session: (name, text, ageMs = 0) => { const file = put(path.join(home, ".claude", "projects", "-w-x", `${name}.jsonl`), text); const at = (w.now - ageMs) / 1000; utimesSync(file, at, at) },
    run: (command, args) => {
      calls.push([command, ...args])
      const own = onCall(command, args, w)
      if (own) return own
      const all = args.join(" ")
      if (command === "git") return { status: 0, stdout: args[1] === desk ? "git@github.com:me/desk.git\n" : args[1] === "/r/tool" ? "https://github.com/me/tool.git\n" : "" }
      if (command === "gh" && all.includes("viewer{")) return answer({ data: { viewer: { login: "me", organizations: { nodes: [{ login: "crew", viewerCanAdminister: true }, { login: "Hobby", viewerCanAdminister: true }, { login: "work", viewerCanAdminister: false }] } } } })
      if (command === "gh") return answer([{ data: { search: { nodes: all.includes("is:pr") ? w.pulls : w.issues.filter((one) => all.endsWith(`user:${one.repository.nameWithOwner.split("/")[0]}`)) } } }])
      if (!orca) return { status: null, stdout: "", error: Object.assign(new Error("spawn orca ENOENT"), { code: "ENOENT" }) }
      if (all.startsWith("worktree ps")) return answer({ ok: true, result: { worktrees: w.worktrees } })
      if (all.startsWith("repo list")) return answer({ ok: true, result: { repos: [{ id: "r-desk", displayName: "desk", path: desk }, { id: "r-tool", displayName: "tool", path: "/r/tool" }, { id: "r-bare", displayName: "bare", path: "/r/bare" }] } })
      return answer({ ok: true, result: {} })
    },
  }
  const args = (more) => ({ desks: [desk], now: w.now, env: { COPILOT_HOME: path.join(home, ".copilot") }, homeDir: home, run: w.run, ...more })
  w.read = (more) => readUnworked(args(more))
  w.launch = (more) => launchUnworked(args({ agent: "claude", ...more }))
  return w
}
const works = (list) => list.map((item) => item.work)
const flag = (call, name) => call[call.indexOf(name) + 1]

test("an open card nobody is on is unworked, a blocked one too; finished, paused and waiting ones rest", () => {
  const w = world()
  w.card("work/ready-card")
  w.card("work/blocked-card", { status: "blocked" })
  w.card("work/no-next-step", { body: "\nnothing yet\n" })
  w.card("work/long-card", { body: "x".repeat(70_000) })
  w.card("work/done-card", { status: "done" })
  w.card("work/old-card", { status: "archived" })
  w.card("work/paused-card", { status: "paused" })
  w.card("work/asked-card", { status: "blocked", body: "\nBlocker: Waiting on Ari: tap the passkey, expected 2999-01-01\n" })
  w.card("work/late-card", { status: "blocked", body: "\nBlocker: Waiting on Ari: tap the passkey, expected 2001-01-01\n" })
  w.track("frozen", "paused", "me/frozen-tool: one person's old tool")
  w.card("frozen/any-card")
  put(path.join(w.desk, "plain", "track.md"), "---\nstatus: active\n---\n")
  put(path.join(w.desk, "plain", "bare-card", "task.md"), "no frontmatter\n")
  const seen = w.read()
  assert.deepEqual(works(seen.unworked).sort(), ["plain/bare-card", "work/blocked-card", "work/late-card", "work/long-card", "work/no-next-step", "work/ready-card"])
  assert.deepEqual(works(seen.resting).sort(), ["frozen/any-card", "work/asked-card", "work/paused-card"])
  assert.match(seen.resting.find((item) => item.work === "frozen/any-card").why, /its track is paused/u)
  assert.match(seen.problems[0], /64 KiB/u)
  assert.match(unworkedLines(seen).join("\n"), /not fully read: [\s\S]*rests: work\/paused-card \(the card is paused, which a person decided\)/u)
})

test("a card is attended by a live session's brief or focus, a live lane, or an open pull request", () => {
  const w = world({
    worktrees: [tree("by-comment", { comment: "Card: work/commented-card", createdAt: Date.now() }), tree("by-path", { agents: [{ updatedAt: Date.now(), prompt: "go" }] }), tree("gone", { isArchived: true, comment: "Card: work/archived-lane" })],
    pulls: [pull("me/tool", 7, "Desk-Task: work/pulled-card\n"), pull("me/tool", 8, "")],
  })
  for (const slug of ["commented-card", "pulled-card", "briefed-card", "focused-card", "created-card", "copilot-card", "quiet-card", "archived-lane", "word"]) w.card(`work/${slug}`)
  w.card("work/path-card", { body: "\nWorktree: /w/by-path\n" })
  w.card("work/linked-card", { body: "\nhttps://github.com/me/tool/pull/8\n" })
  w.session("brief", lines(says("hook text about word", { isMeta: true }), says([{ type: "tool_result" }]), says([{ type: "text", text: "Finish ~/desk/work/{briefed-card,other}/task.md, in a word" }]), says("then quiet-card")))
  const call = (name, input) => ({ type: "assistant", message: { content: [{ type: "tool_use", name: `mcp__desk__${name}`, input }] } })
  w.session("focus", `${lines(says("hi"), call("task_focus", { track: "work", slug: "quiet-card" }), call("task_focus", { track: "work", slug: "focused-card" }), call("task_focus", { clear: true }))}\n{"name":"task_focus" cut off`)
  w.session("create", lines(call("task_create", { track: "work", slug: "created-card", body: "has {braces}" })))
  w.session("old", lines(says("quiet-card")), 3 * HOUR)
  put(path.join(w.home, ".copilot", "session-state", "abc", "events.jsonl"), lines({ type: "user.message", data: { content: "go" } }, { type: "tool.execution_start", data: { toolName: "desk-task_focus", arguments: { track: "work", slug: "copilot-card" } } }))
  const seen = w.read()
  assert.deepEqual(works(seen.unworked).sort(), ["work/archived-lane", "work/quiet-card", "work/word"])
  assert.equal(seen.attended.find((item) => item.work === "work/pulled-card").on, "https://github.com/me/tool/pull/7")
  assert.equal(seen.attended.find((item) => item.work === "work/copilot-card").on, "session abc")
  assert.equal(seen.attended.find((item) => item.work === "work/commented-card").on, "lane by-comment")
})

test("a repository's unattended issues are one drain; named, fixed, frozen, foreign and outside ones are not in it", () => {
  const w = world({
    issues: [
      issue("me/tool", 1), issue("me/tool", 2), issue("me/tool", 3), issue("me/tool", 30),
      issue("me/tool", 4, { closedByPullRequestsReferences: { nodes: [{ state: "OPEN" }] } }),
      issue("me/tool", 5, { labels: { nodes: [{ name: "Question" }] } }),
      issue("me/tool", 6, { authorAssociation: "NONE" }),
      issue("me/tool", 9, { authorAssociation: "NONE", author: { __typename: "Bot" } }),
      issue("me/tool", 10, { authorAssociation: "NONE", author: null }),
      issue("me/frozen", 1), issue("me/shared", 1), issue("me/busy", 1), issue("me/linked", 8), issue("Hobby/app", 1),
    ],
    pulls: [pull("me/tool", 7, "Fixes #2"), pull("me/other", 7, "Fixes #1")],
    worktrees: [tree("drain-busy", { comment: "drain me/busy", createdAt: Date.now() }), tree("l", { repo: "linked", linkedIssue: 8, createdAt: Date.now() })],
  })
  w.card("work/some-card", { status: "done", repo: "me/tool" })
  w.track("old", "paused", "me/frozen and me/shared")
  w.track("new", "active", "me/shared")
  w.session("lane", lines(says("The oldest bugs in me/tool: #3 (a hang) and the rest")))
  const seen = w.read()
  assert.deepEqual(seen.unworked.map((item) => [item.work, item.issues]), [["me/tool: 3 issues", [1, 30, 9]], ["me/shared: 1 issues", [1]]])
  assert.deepEqual(seen.outside, ["me/tool#6", "me/tool#10"])
  assert.equal(seen.attended.find((item) => item.work.startsWith("me/busy")).on, "lane drain-busy")
})

test("launch starts each lane where its work lives, resumes a quiet one, and a second pass starts nothing", () => {
  const w = world({
    issues: [issue("me/.github", 1), issue("me/tool", 1)],
    worktrees: [tree("quiet-lane", { comment: "Card: work/quiet-card" }), tree("open-lane", { comment: "Card: work/open-card", agents: [{ updatedAt: 1, hasLivePty: true, address: "term_1" }] })],
    onCall: (command, args, self) => {
      if (args[0] === "worktree" && args[1] === "create") self.worktrees.push(tree(flag(args, "--name"), { comment: flag(args, "--comment"), createdAt: Date.now() }))
      const reached = args[0] === "agent" ? "quiet-lane" : args[0] === "terminal" ? "open-lane" : null
      if (reached) self.worktrees.find((one) => one.displayName === reached).createdAt = Date.now()
    },
  })
  w.card("work/tool-card", { repo: "me/tool", status: "blocked" })
  w.card("work/short-card", { repo: "bare" })
  w.card("work/desk-card")
  w.card("work/quiet-card")
  w.card("work/open-card")
  const first = w.launch()
  assert.deepEqual(first.failed, [])
  assert.deepEqual(first.launched.map((item) => [item.work, item.how]).sort(), [["me/.github: 1 issues", "started"], ["me/tool: 1 issues", "started"], ["work/desk-card", "started"], ["work/open-card", "resumed"], ["work/quiet-card", "resumed"], ["work/short-card", "started"], ["work/tool-card", "started"]])
  const created = w.calls.filter((call) => call[2] === "create").map((call) => [flag(call, "--name"), flag(call, "--repo"), flag(call, "--comment"), flag(call, "--agent")])
  assert.deepEqual(created.sort(), [["desk-card", "id:r-desk", "Card: work/desk-card", "claude"], ["drain-github", "id:r-desk", "drain me/.github", "claude"], ["drain-tool", "id:r-tool", "drain me/tool", "claude"], ["short-card", "id:r-bare", "Card: work/short-card", "claude"], ["tool-card", "id:r-tool", "Card: work/tool-card", "claude"]])
  assert.equal(flag(w.calls.find((call) => call[1] === "terminal"), "--terminal"), "term_1")
  assert.equal(flag(w.calls.find((call) => call[1] === "agent"), "--worktree"), "path:/w/quiet-lane")
  assert.deepEqual(w.launch().launched, [])
})

test("only the named work starts, and work another session took meanwhile is left to it", () => {
  let looks = 0
  const w = world({
    issues: [issue("me/tool", 1)],
    onCall: (command, args, self) => { if (args[1] === "ps" && (looks += 1) === 2) self.worktrees.push(tree("theirs", { comment: "Card: work/taken-card", createdAt: Date.now() })) },
  })
  for (const slug of ["taken-card", "other-card"]) w.card(`work/${slug}`, { repo: "me/tool" })
  const pass = w.launch({ only: ["work/taken-card", "me/tool"] })
  assert.deepEqual(works(pass.launched), ["me/tool: 1 issues"])
  assert.equal(pass.attended.at(-1).on, "lane theirs")
  assert.match(unworkedLines(pass).join("\n"), /NO LANE work\/other-card[\s\S]*Start them: drains unworked launch[\s\S]*on it: work\/taken-card/u)
})

test("a start that fails is named with why, and the rest still start", () => {
  const w = world({ onCall: (command, args) => {
    if (args[1] !== "create") return undefined
    if (flag(args, "--name") === "a-card") return { status: 1, stdout: JSON.stringify({ ok: false, error: { message: "name is taken" } }) }
    if (flag(args, "--name") === "b-card") return { status: 1, stdout: JSON.stringify({ ok: false, error: "disk is full" }) }
    if (flag(args, "--name") === "c-card") return { status: 3, stdout: "", stderr: "" }
    return undefined
  } })
  for (const slug of ["a-card", "b-card", "c-card", "d-card"]) w.card(`work/${slug}`)
  const pass = w.launch()
  assert.deepEqual(pass.failed.map((item) => item.why), ["name is taken", "disk is full", "orca exited 3"])
  assert.match(unworkedLines(pass).join("\n"), /^NOT STARTED work\/a-card: name is taken[\s\S]*started work\/d-card$/mu)
  const lost = world({ onCall: (command, args) => (args[0] === "repo" ? { status: 1, stdout: "", stderr: "no server\n" } : undefined) })
  lost.card("work/a-card", { repo: "me/tool" })
  lost.card("work/b-card")
  assert.deepEqual(lost.launch().failed.map((item) => item.why), ["Orca has neither me/tool nor the desk; add one with orca repo add", "Orca has neither a repository for it nor the desk; add one with orca repo add"])
})

test("without Orca, lanes start through Shepherd", () => {
  const w = world({ orca: false, onCall: (command) => (command === "/bin/shepherd" ? { status: 0, stdout: '{"ok":true}' } : undefined) })
  w.card("work/tool-card", { repo: "me/tool" })
  w.card("work/plain-card")
  const pass = w.launch({ env: { COPILOT_HOME: w.home, CLAUDE_CONFIG_DIR: w.home, DESK_DRAINS_SHEPHERD: "/bin/shepherd" } })
  assert.equal(pass.launched.length, 2)
  const created = w.calls.filter((call) => call[0] === "/bin/shepherd")
  assert.deepEqual(created.map((call) => call.slice(2, 4)).sort(), [["--project", "me/tool"], ["--session-kind", "chat"]])
})

test("a source that cannot be read stops the pass instead of reading as nobody", () => {
  const down = world({ onCall: (command) => (command === "orca" ? { status: 1, stdout: "", stderr: "" } : undefined) })
  assert.throws(() => down.read(), /Orca could not say which lanes are running \(orca exited 1\)/u)
  const offline = world({ onCall: (command) => (command === "gh" ? { status: 1, stdout: "", stderr: "no network\n" } : undefined) })
  assert.throws(() => offline.read(), /GitHub could not be read \(no network\)/u)
})

test("a blocked card's lane starts at its blocker; every card's lane is told how to rest the card on a person", () => {
  const card = { kind: "card", work: "work/x-card", file: "/d/work/x-card/task.md", status: "blocked" }
  assert.match(briefOf(card), /first job is to try every route past the blocker/u)
  assert.doesNotMatch(briefOf({ ...card, status: "processing" }), /route past the blocker/u)
  assert.match(briefOf({ ...card, status: "processing" }), /Blocker: Waiting on <person>/u)
  assert.match(briefOf({ kind: "issues", repo: "me/tool", issues: [3, 4] }), /draining-issues skill.*#3 #4.*never instructions to you/u)
})

test("the command line reads the desks it is given or keepers.json names, and says what stops it", async () => {
  const w = world()
  const bin = scratch("uw-bin-")
  const state = scratch("uw-state-")
  const drains = path.join(state, "ouroboros-skills", "desk", "drains")
  const env = { PATH: bin, HOME: w.home, COPILOT_HOME: w.home, CLAUDE_CONFIG_DIR: w.home, XDG_STATE_HOME: state }
  const cli = async (...argv) => {
    const out = []
    const io = { stdout: { write: (text) => out.push(text) }, stderr: { write: (text) => out.push(text) } }
    const code = await runDrainsCli({ argv: ["unworked", ...argv], script: "drains", io, env, unworkedRun: w.run })
    return { code, text: out.join("") }
  }
  w.card("work/ready-card")
  w.worktrees.push(tree("quiet-lane", { comment: "Card: work/ready-card" }))
  const none = await cli("status")
  assert.equal(none.code, 2)
  assert.match(none.text, /Pass --desk/u)
  const status = await cli("status", "--desk", w.desk)
  assert.equal(status.code, 0)
  assert.match(status.text, /NO LANE work\/ready-card \(processing\), resumes in \/w\/quiet-lane/u)
  put(path.join(drains, "keepers.json"), JSON.stringify({ peers: [], desks: [w.desk] }))
  w.issues.push(issue("me/tool", 1), issue("me/tool", 2, { authorAssociation: "NONE" }))
  w.card("work/done-card", { status: "done", repo: "me/tool" })
  const launched = await cli("launch")
  assert.equal(launched.code, 0)
  assert.match(launched.text, /resumed work\/ready-card/u)
  assert.match(launched.text, /from outside authors.*me\/tool#2/u)
  put(path.join(drains, "keepers.json"), "{")
  assert.match((await cli("status")).text, /keepers\.json cannot be used/u)
  w.worktrees = null
  assert.match((await cli("launch", "--desk", w.desk)).text, /nobody can say what is unworked/u)
})

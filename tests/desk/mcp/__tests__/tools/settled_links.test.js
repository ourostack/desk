// A card's sentence about a pull request stays as it was typed; opening the card says what GitHub says now.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { desk_context } from "../../../../../plugins/desk/mcp/src/tools/context.js"
import { linksIn, settledLinks } from "../../../../../plugins/desk/mcp/src/tools/settled-links.js"
import { taskFocus } from "../../../../../plugins/desk/mcp/src/tools/task-focus.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot } from "./_helpers.js"

const pull = (state, closedAt = null) => ({ __typename: "PullRequest", state, closedAt })
const GITHUB = {
  "sample/pumps#7": pull("MERGED", "2026-02-03T10:20:30Z"),
  "sample/pumps#8": pull("OPEN"),
  "sample/pumps#9": pull("CLOSED", "2026-02-04T01:02:03Z"),
  "sample/valves#4": { __typename: "Issue", state: "CLOSED", closedAt: "2026-02-05T01:02:03Z" },
}

const ask = (content, gh, data = {}) => settledLinks({ card: { content, data }, gh })

// `gh api graphql` over GITHUB: a link it does not have answers null and makes gh exit 1, as the real one does.
function fakeGh(calls = []) {
  return async (args, options) => {
    calls.push({ args, options })
    const data = {}
    for (const [, alias, owner, name, number] of args[5].matchAll(/(l\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ issueOrPullRequest\(number: (\d+)\)/gu)) {
      const item = GITHUB[`${owner}/${name}#${number}`]
      data[alias] = item === undefined ? null : { issueOrPullRequest: item }
    }
    return { code: Object.values(data).includes(null) ? 1 : 0, stdout: JSON.stringify({ data }), stderr: "" }
  }
}

test("linksIn reads each GitHub link once from the card's current words, never from its past, a fence, another host or a file path", () => {
  const content = [
    "Wait for sample/pumps#7 and [it](https://github.com/Sample/Pumps/pull/7), then https://github.com/sample/valves/issues/4.",
    "- 2026-01-02: sample/pumps#1 is open", "  and so is sample/pumps#2", "- **2026-01-03** sample/pumps#3",
    "```", "sample/pumps#5", "```",
    "https://git.example.com/sample/pumps/pull/6 src/sample/pumps#6 the #1 priority",
    "", "## Progress log", "- sample/pumps#10 opened", "", "## Notes", "See sample/pumps#12.",
  ].join("\n")
  assert.deepEqual(linksIn(content).links.map(({ owner, name, number }) => `${owner}/${name}#${number}`), ["sample/pumps#7", "sample/valves#4", "sample/pumps#12"])
  assert.deepEqual(linksIn("## Progress log\n\n**Next step:** Wait for sample/pumps#7.\n").links, [{ owner: "sample", name: "pumps", number: 7 }], "the next step is read wherever it sits")
})

test("a bare number belongs to the card's only GitHub repository, and is named as unknown on any other card", () => {
  const link = [{ owner: "sample", name: "pumps", number: 17 }]
  for (const repo of [{ name: "sample/pumps" }, { name: "pumps", url: "https://github.com/sample/pumps.git" }]) assert.deepEqual(linksIn("PR #17", [repo, null, { name: "elsewhere" }, { name: "sample/taps", url: "https://git.example.com/sample/taps" }]), { links: link, unnamed: [] })
  assert.deepEqual(linksIn("PR #17, #17", [{ name: "sample/pumps" }, { name: "sample/valves" }]), { links: [], unnamed: ["#17"] })
  for (const repos of [[], [{ name: "sample/valves" }]]) assert.deepEqual(linksIn("#17 is https://github.com/sample/pumps/pull/17", repos), { links: link, unnamed: [] }, "a full link on the card says which repository the number is in")
  assert.deepEqual(linksIn("PR #17"), { links: [], unnamed: ["#17"] })
})

test("one request says which links merged or closed, leaves out the open ones and names what GitHub did not answer", async () => {
  const calls = []
  const { settled_links: said } = await ask("sample/pumps#7 sample/pumps#8 sample/pumps#9 sample/valves#4 sample/gone#1 #55", fakeGh(calls))
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args.slice(0, 4), ["api", "graphql", "--hostname", "github.com"])
  assert.deepEqual(said.links, [
    "sample/pumps#7 merged 2026-02-03T10:20Z",
    "sample/pumps#9 closed without merging 2026-02-04T01:02Z",
    "sample/valves#4 issue closed 2026-02-05T01:02Z",
  ])
  assert.match(said.note, /fix it with task_update `correct`/u)
  assert.match(said.not_checked, /sample\/gone#1; the card does not say which repository #55 is in/u)
})

test("nothing is said when every link is open, and nothing is asked for a finished card, a card with no links or a test with no runner", async () => {
  assert.deepEqual(await ask("sample/pumps#8", fakeGh()), {})
  const calls = []
  const gh = fakeGh(calls)
  for (const status of ["done", "cancelled"]) assert.deepEqual(await ask("sample/pumps#7", gh, { status }), {})
  assert.deepEqual(await ask("no links", gh), {})
  assert.deepEqual(await ask("sample/pumps#7"), {})
  assert.match((await ask("PR #55", gh)).settled_links.not_checked, /^the card does not say/u)
  assert.equal(calls.length, 0)
})

test("a GitHub that cannot be reached is said, never thrown and never read as open", async () => {
  for (const gh of [async () => ({ code: null, stdout: "", timedOut: true }), async () => { throw new Error("no gh") }]) {
    const { settled_links: said } = await ask("sample/pumps#7", gh)
    assert.deepEqual(Object.keys(said), ["not_checked"])
    assert.match(said.not_checked, /sample\/pumps#7/u)
  }
})

test("task_focus and desk_context put it beside a quiet card's next step and leave the card as it was", async () => {
  const root = await mkTempDeskRoot()
  const file = path.join(root, "water", "new-pump", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const card = "---\ntitle: New pump\nstatus: processing\n---\n\nThe pump is not merged yet: sample/pumps#7.\n\n**Next step:** When sample/pumps#8 merges, fit it.\n"
  await fs.writeFile(file, card)
  const call = { deskRoot: root, input: { track: "water", slug: "new-pump" }, gh: fakeGh() }
  const focused = await taskFocus(call)
  assert.equal(focused.next_step, "When sample/pumps#8 merges, fit it.")
  assert.deepEqual(focused.settled_links.links, ["sample/pumps#7 merged 2026-02-03T10:20Z"])
  const { task, budget } = await desk_context(call)
  assert.deepEqual(task.settled_links, focused.settled_links)
  assert.ok(budget.used_chars <= budget.char_budget)
  assert.equal(await fs.readFile(file, "utf8"), card)
  const tight = await desk_context({ ...call, input: { ...call.input, token_budget: 200 } })
  assert.deepEqual(tight.task.settled_links, focused.settled_links, "a small budget cuts the card, not this")
  const ended = await taskFocus({ ...call, input: { ...call.input, turn_end: { kind: "done", shipped: "abc1234" } } })
  assert.equal(ended.settled_links, undefined)
})

test("a small context keeps both reminders and only whole link results that fit", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "new-pump" }
  const file = path.join(deskRoot, "water", "new-pump", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const merged = { issueOrPullRequest: pull("MERGED", "2026-02-03T10:20:30Z") }
  const gh = async () => ({ stdout: JSON.stringify({ data: { l0: merged, l1: merged, l2: merged } }) })
  const call = { deskRoot, input, gh }
  const tiny = () => desk_context({ ...call, input: { ...input, token_budget: 200 } })
  const write = refs => fs.writeFile(file, `---\nstatus: processing\n---\n**Next step:** Handed off to the installation worker.\n\n${refs}\n`)
  const check = ({ task, budget, track_context }) => {
    const { before_editing, before_handover, settled_links, frontmatter, content } = task
    const trackChars = (track_context?.title?.length ?? 0) + (track_context?.scope?.length ?? 0) + (track_context?.excerpt?.length ?? 0)
    const actual = JSON.stringify({ before_editing, before_handover, settled_links }).length + JSON.stringify(frontmatter).length + content.length + trackChars
    assert.ok(actual <= 800, `${actual} characters returned for 800 available`)
    assert.equal(budget.used_chars, actual)
    assert.equal(budget.truncated, true)
    assert.match(before_editing, /coordinate before editing/iu)
    assert.match(before_handover, /what they asked for yet\.$/u)
    assert.equal(settled_links.truncated, true)
  }
  const refs = "sample/pumps#11 sample/pumps#12 sample/pumps#13"
  await write(refs)
  const full = await desk_context(call)
  const small = await tiny()
  check(small)
  assert.equal(full.task.settled_links.links.length, 3)
  assert.equal(full.task.settled_links.truncated, undefined)
  assert.equal(small.task.before_handover, full.task.before_handover)
  assert.equal(small.task.before_editing, full.task.before_editing)
  assert.ok(small.task.settled_links.links.length > 0)
  assert.deepEqual(small.task.settled_links.links, full.task.settled_links.links.slice(0, small.task.settled_links.links.length))
  await write(`${refs} sample/${"x".repeat(800)}#14`)
  const partial = await tiny()
  check(partial)
  assert.match(partial.task.settled_links.not_checked, /check|verif/iu)
  assert.match((await desk_context(call)).task.settled_links.not_checked, /#14/u)
  await fs.writeFile(path.join(deskRoot, "water", "track.md"), `---\ntitle: Water\nscope: ${"pumps ".repeat(60)}\n---\n`)
  check(await tiny())
})

test("a 200-token context counts the frontmatter it returns beside notices and flags an omitted object", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "new-pump", token_budget: 200 }
  const file = path.join(deskRoot, input.track, input.slug, "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const merged = { issueOrPullRequest: pull("MERGED", "2026-02-03T10:20:30Z") }
  const gh = async () => ({ stdout: JSON.stringify({ data: { l0: merged, l1: merged, l2: merged } }) })
  const read = async (length, next, tokens = 200) => {
    const padding = "x".repeat(length - JSON.stringify({ status: "processing", padding: "" }).length)
    await fs.writeFile(file, `---\nstatus: processing\npadding: ${padding}\n---\n**Next step:** ${next}\n\nsample/pumps#11 sample/pumps#12 sample/pumps#13\n`)
    const { task, budget } = await desk_context({ deskRoot, input: { ...input, token_budget: tokens }, gh })
    const { before_editing, before_handover, settled_links } = task
    const actual = JSON.stringify({ before_editing, before_handover, settled_links }).length + JSON.stringify(task.frontmatter).length + task.content.length
    assert.equal(budget.used_chars, actual)
    assert.ok(actual <= tokens * 4)
    assert.match(before_handover, /what they asked for yet\.$/u)
    return { task, budget }
  }
  const assigned = "Handed off to the installation worker."
  const small = await read(187, assigned)
  assert.equal(JSON.stringify(small.task.frontmatter).length, 187)
  assert.match(small.task.before_editing, /coordinate before editing/iu)
  assert.equal(small.task.settled_links.truncated, true)
  const oversized = await read(1200, assigned)
  assert.equal(oversized.task.frontmatter_truncated, true)
  assert.equal(oversized.budget.truncated, true)
  assert.equal(oversized.task.before_editing, small.task.before_editing)
  assert.equal((await read(1200, "Review the filter.")).task.before_editing, undefined)
  const roomy = await read(1200, assigned, 4000)
  assert.equal(JSON.stringify(roomy.task.frontmatter).length, 1200)
  assert.equal(roomy.budget.truncated, false)
  assert.equal(roomy.task.settled_links.links.length, 3)
})

test("an oversized open PR pointer still leaves room for handover and reports truncation", async () => {
  const deskRoot = await mkTempDeskRoot()
  const file = path.join(deskRoot, "water", "new-pump", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `---\nstatus: processing\n---\n**Next step:** Fix sample/${"x".repeat(900)}#12.\n`)
  const gh = async () => ({ stdout: JSON.stringify({ data: { l0: { issueOrPullRequest: { ...pull("OPEN"), headRefName: "fix/issue-12" } } } }) })
  const { task, budget } = await desk_context({ deskRoot, input: { track: "water", slug: "new-pump", token_budget: 200 }, gh })
  assert.match(task.before_editing, /coordinate before editing/iu)
  assert.match(task.before_handover, /what they asked for yet\.$/u)
  assert.equal(budget.truncated, true)
  const actual = JSON.stringify({ before_editing: task.before_editing, before_handover: task.before_handover }).length + JSON.stringify(task.frontmatter).length + task.content.length
  assert.ok(actual <= 800)
  assert.equal(budget.used_chars, actual)
})

test("blank Git origin preserves a focused creation, its card-only notice and genuine failure on a duplicate", async () => {
  const { callTool } = await import("../../../../../plugins/desk/mcp/src/server.js")
  const { createFocusHolder } = await import("../../../../../plugins/desk/mcp/src/runtime/desk-session.js")
  const deskRoot = await mkTempDeskRoot()
  const launchCwd = await mkTempDeskRoot()
  await fs.mkdir(path.join(launchCwd, ".git"))
  await fs.writeFile(path.join(launchCwd, ".git", "HEAD"), "ref: refs/heads/main\n")
  await fs.writeFile(path.join(launchCwd, ".git", "config"), '[remote "origin"]\nurl = ""\n')
  const focus = createFocusHolder()
  const ctx = { deskRoot, statusContext: { launchCwd, focus } }
  const task = { track: "water", slug: "replace-filter" }
  const input = { ...task, title: "Replace filter", repos: [{ name: "sample/pumps" }], focus: true, body: "**Next step:** Handed off to the installation worker." }
  const created = await callTool({ ...ctx, name: "task_create", input })
  const result = JSON.parse(created.content[0].text)
  assert.deepEqual(focus.get(), task)
  const file = path.join(deskRoot, task.track, task.slug, "task.md")
  const card = await fs.readFile(file, "utf8")
  assert.equal(result.status, "created", result.message)
  assert.match(result.before_editing, /handoff/iu)
  const resumed = await callTool({ ...ctx, name: "desk_context", input: task })
  assert.equal(JSON.parse(resumed.content[0].text).task.before_editing, result.before_editing)
  focus.set(null)
  const duplicate = await callTool({ ...ctx, name: "task_create", input: { ...input, body: "Do not replace this card." } })
  assert.equal(duplicate.isError, true)
  assert.equal(JSON.parse(duplicate.content[0].text).code, "task_create_task_already_exists_at")
  assert.equal(focus.get(), null)
  assert.equal(await fs.readFile(file, "utf8"), card)
})

test("a follow-up sees another checkout on focused creation and resume, without a claim or issue", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "replace-filter", title: "Replace filter", repos: [{ name: "sample/pumps" }] }
  const current = path.join(deskRoot, "own")
  const other = path.join(deskRoot, "private-location")
  for (const dir of [current, other]) {
    await fs.mkdir(path.join(dir, ".git"), { recursive: true })
    await fs.writeFile(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n")
    await fs.writeFile(path.join(dir, ".git", "config"), '[remote "origin"]\nurl = https://github.com/sample/pumps.git\n')
  }
  let branch = "work/replace-filter"
  const inspect = async dir => ({
    current: dir, branch: dir === current ? "my/replace-filter" : branch,
    trees: [{ dir: current, branch: "my/replace-filter" }, { dir: other, branch }],
  })
  const statusContext = { launchCwd: current, focus: { set() {} } }
  const call = { deskRoot, input, statusContext, inspect }
  const created = await task_create({ ...call, input: { ...input, focus: true } })
  assert.match(created.before_editing, /worktree list/u)
  assert.doesNotMatch(created.before_editing, /private-location|work\/|owner|claimed/u)
  const peer = { ...call, statusContext: { launchCwd: other } }
  const [a, b] = await Promise.all([taskFocus(call), desk_context(peer)])
  assert.equal(a.before_editing, created.before_editing)
  assert.equal(b.task.before_editing, a.before_editing)
  assert.match(a.before_editing, /coordinate/iu)
  const file = path.join(deskRoot, "water", "replace-filter", "task.md")
  const original = await fs.readFile(file, "utf8")
  await fs.writeFile(file, `${original}\nFor comparison see sample/valves#19.\n`)
  const comparison = async () => ({ stdout: JSON.stringify({ data: { l0: { issueOrPullRequest: { ...pull("OPEN"), headRefName: "fix/another" } } } }) })
  assert.equal((await taskFocus({ ...call, gh: comparison })).before_editing, created.before_editing)
  await fs.writeFile(file, `${original}\n**Next step:** Replace the filter. For comparison see sample/valves#19.\n`)
  assert.equal((await desk_context({ ...call, gh: comparison })).task.before_editing, created.before_editing)
  await fs.writeFile(file, `${original}\n**Next step:** Replace the filter. For comparison see sample/pumps#19.\n`)
  assert.equal((await desk_context({ ...call, gh: comparison })).task.before_editing, created.before_editing)
  await fs.writeFile(file, `${original}\n**Next step:** For comparison, see sample/pumps#19.\n`)
  assert.equal((await taskFocus({ deskRoot, input, gh: comparison })).before_editing, undefined)
  await fs.writeFile(file, original)
  for (branch of ["review/replace-filter", "work/replace-filter-tests", "main"]) {
    assert.equal((await taskFocus(call)).before_editing, undefined)
  }
  const resources = "## Resources\n| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |\n|---|---|---|---|---|---|\n"
  branch = "topic/other-name"
  await fs.writeFile(file, `${original}\n${resources}| branch:sample/pumps#topic/other-name | step install | - | remove | - | - |\n`)
  assert.match((await taskFocus(call)).before_editing, /resource on this card/u)
  await fs.writeFile(file, `${original}\n${resources}| worktree:${other} | step install | - | remove | - | named transfer |\n`)
  assert.equal((await taskFocus(call)).before_editing, undefined)
  await fs.writeFile(file, `${original}\n**Next step:** Fix https://github.com/sample/pumps/issues/17.\n`)
  branch = "work/issue-17-pump"
  const offline = async () => ({ timedOut: true, stdout: "" })
  assert.match((await taskFocus({ ...call, gh: offline })).before_editing, /issue #17/u)
  branch = "work/issue-170"
  const mine = async () => ({ stdout: JSON.stringify({ data: { l0: { issueOrPullRequest: { ...pull("OPEN"), headRefName: "my/replace-filter" } } } }) })
  assert.equal((await taskFocus({ ...call, gh: mine })).before_editing, undefined)
  const fork = async () => ({ stdout: JSON.stringify({ data: { l0: { issueOrPullRequest: {
    ...pull("OPEN"), headRefName: "my/replace-filter", headRepository: { nameWithOwner: "fork/pumps" },
  } } } }) })
  assert.match((await taskFocus({ ...call, gh: fork })).before_editing, /sample\/pumps#17/u)
  await fs.writeFile(file, `${original}\n**Next step:** Fix https://github.com/sample/valves/issues/17.\n`)
  branch = "work/issue-17-pump"
  assert.equal((await taskFocus({ ...call, gh: offline })).before_editing, undefined)
  await fs.writeFile(file, original)
  branch = "work/replace-filter"
  await fs.writeFile(file, original.replace("sample/pumps", "sample/valves"))
  assert.equal((await taskFocus(call)).before_editing, undefined)
  await fs.writeFile(file, original)
  await fs.utimes(path.join(other, ".git", "HEAD"), new Date(0), new Date(0))
  assert.equal((await taskFocus(call)).before_editing, undefined)
  assert.equal((await taskFocus({ ...call, inspect: async () => { throw new Error("git unavailable") } })).before_editing, undefined)
  assert.equal((await taskFocus({ ...call, inspect: () => new Promise(() => {}) })).before_editing, undefined)
})

test("a matching checkout offers a read-only comparison and an optional handoff for the current card", async () => {
  const deskRoot = await mkTempDeskRoot()
  const root = await fs.realpath(await mkTempDeskRoot())
  const project = path.join(root, "project")
  const other = path.join(root, "private-location")
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd, encoding: "utf8", timeout: 10000, env: { ...process.env, GIT_ALLOW_PROTOCOL: "" },
  }).trim()
  await fs.mkdir(project)
  git(project, "init", "-q", "-b", "main")
  git(project, "config", "remote.origin.url", "https://github.com/sample/labels.git")
  await fs.writeFile(path.join(project, "label.txt"), "Small\n")
  git(project, "add", "label.txt")
  git(project, "commit", "-qm", "Initial label")
  git(project, "worktree", "add", "-q", "-b", "private-worker/adjust-label", other)
  const input = { track: "packing", slug: "adjust-label" }
  const folder = path.join(deskRoot, input.track, input.slug)
  await fs.mkdir(folder, { recursive: true })
  const card = "---\nstatus: processing\nrepos:\n  - name: sample/labels\n---\n**Next step:** Change the small label to medium.\n"
  await fs.writeFile(path.join(folder, "task.md"), card)
  const call = { deskRoot, input, statusContext: { launchCwd: project } }
  const focus = async () => (await taskFocus(call)).before_editing
  assert.match(await focus(), /worktree list/u, "a concurrent start is only a lead")
  await fs.writeFile(path.join(project, "notes.txt"), "Another change\n")
  git(project, "add", "notes.txt")
  git(project, "commit", "-qm", "Local notes")
  await fs.writeFile(path.join(other, "label.txt"), "Medium\n")
  const uncertain = await focus()
  const inspect = notice => git(project, .../`git (diff HEAD\.\.\.[0-9a-f]+ --)`/u.exec(notice)[1].split(" "))
  assert.equal(inspect(uncertain), "", "the local branch is ahead, but the peer has uncommitted work")
  assert.match(git(other, "status", "--porcelain"), /label\.txt/u)
  assert.match(uncertain, /uncommitted/iu)
  assert.match(uncertain, /only.*(?:independent|separate|distinct)/iu)
  for (const risk of [/partial/iu, /empty/iu, /fail/iu, /unclear|uncertain/iu]) {
    assert.match(uncertain.split(". ").find(sentence => /coordinate/iu.test(sentence)), risk)
  }
  assert.doesNotMatch(uncertain, /different, proceed/iu)
  git(other, "commit", "-qam", "Private subject")
  const peer = git(other, "rev-parse", "HEAD")
  await fs.writeFile(path.join(folder, "task.md"), card.replace("medium.", "medium and add a barcode."))
  const partial = await focus()
  assert.doesNotMatch(inspect(partial), /barcode/u)
  assert.match(partial, /coordinate.*partial/iu)
  assert.deepEqual(await fs.readdir(folder), ["task.md"])
  await fs.writeFile(path.join(folder, "task.md"), card)
  const [notice, context] = await Promise.all([focus(), desk_context({ ...call, input: { ...input, token_budget: 200 } })])
  assert.equal(context.task.before_editing, notice)
  assert.match(context.task.before_handover, /each thing they asked for/u)
  assert.ok(context.budget.used_chars <= context.budget.char_budget)
  const { before_editing, before_handover, frontmatter, content } = context.task
  assert.equal(context.budget.used_chars, JSON.stringify({ before_editing, before_handover }).length + JSON.stringify(frontmatter).length + content.length)
  assert.doesNotMatch(notice, /private|fixture@|label\.txt|Small|Medium/iu)
  assert.match(inspect(notice), /-Small\n\+Medium/u)
  assert.match(notice, /(?:verified|confirmed) (?:duplicate|overlap)/iu)
  assert.match(notice, /if .*volunteer.*(?:share|sharing)/iu)
  assert.doesNotMatch(notice, /task lead|accepted|assigned to/iu)
  const update = JSON.parse(/`task_update` (\{.+\})/u.exec(notice)[1])
  assert.deepEqual(Object.keys(update).sort(), ["log", "slug", "track"])
  assert.equal(update.track, input.track)
  assert.equal(update.slug, input.slug)
  assert.ok(update.log.includes(peer.slice(0, 12)))
  assert.match(update.log, /defer.*I (?:offer|volunteer) to verify/iu)
  assert.deepEqual(await fs.readdir(folder), ["task.md"], "inspection did not log or change the task")
  assert.equal(await fs.readFile(path.join(folder, "task.md"), "utf8"), card)
  const logged = await task_update({ deskRoot, input: update, spawnGit: () => ({ status: 1 }), schedulePush: () => assert.fail("unexpected publication") })
  assert.equal(logged.status, "logged")
  assert.ok((await fs.readFile(path.join(folder, "log.md"), "utf8")).includes(update.log))
  git(other, "branch", "-m", "review/adjust-label")
  assert.equal(await focus(), undefined)
  git(other, "branch", "-m", "work/adjust-label-size")
  assert.equal(await focus(), undefined)
  assert.equal(git(other, "rev-parse", "HEAD"), peer)
  assert.equal(git(project, "status", "--porcelain"), "")
  assert.equal(git(other, "status", "--porcelain"), "")
})

test("safe later comparisons survive equal or unreadable tips without exposing legacy names", async () => {
  const current = await mkTempDeskRoot()
  const refs = path.join(current, ".git", "refs", "heads")
  await fs.mkdir(path.join(refs, "topic"), { recursive: true })
  await fs.writeFile(path.join(current, ".git", "HEAD"), "ref: refs/heads/main\n")
  await fs.writeFile(path.join(refs, "main"), "a".repeat(40))
  await fs.writeFile(path.join(refs, "topic", "adjust-label"), "b".repeat(40))
  await fs.writeFile(path.join(current, ".git", "config"), '[remote "origin"]\nurl = https://github.com/sample/labels.git\n')
  const inspect = async () => ({
    current, branch: "main",
    trees: [{ dir: current, branch: "main" }, { dir: "other", branch: "topic/adjust-label", sessions: 1 }],
  })
  const card = { content: "", data: { repos: [{ name: "sample/labels" }] } }
  for (const track of ["sk-private", "quoted`name"]) {
    const result = await settledLinks({ card, task: { track, slug: "adjust-label", launchCwd: current }, inspect })
    assert.match(result.before_editing, /worktree list/u)
    assert.doesNotMatch(result.before_editing, /task_update|private|quoted|git diff/u)
  }
  const task = { track: "packing", slug: "adjust-label", launchCwd: current }
  assert.match((await settledLinks({ card, task, inspect })).before_editing, /git diff/u)
  const mixed = async () => {
    const local = await inspect()
    local.trees.unshift({ dir: "missing", branch: "missing/adjust-label", sessions: 1 },
      { dir: "same", branch: "same/adjust-label", sessions: 1 })
    return local
  }
  await fs.mkdir(path.join(refs, "same"))
  await fs.writeFile(path.join(refs, "same", "adjust-label"), "a".repeat(40))
  const { before_editing: offered } = await settledLinks({ card, task, inspect: mixed })
  const command = /`git (diff HEAD\.\.\.[0-9a-f]+ --)`/u.exec(offered)[1]
  assert.ok(command.includes("b".repeat(40)))
  await fs.mkdir(path.join(current, ".git", "objects"))
  assert.throws(() => execFileSync("git", command.split(" "), { cwd: current, timeout: 10000, stdio: "pipe", env: { ...process.env, GIT_ALLOW_PROTOCOL: "" } }),
    error => Number.isInteger(error.status) && error.status !== 0)
  assert.match(offered, /coordinate.*fail/iu)
  await fs.writeFile(path.join(refs, "topic", "adjust-label"), "not-a-commit")
  const fallback = (await settledLinks({ card, task, inspect: mixed })).before_editing
  assert.match(fallback, /worktree list/u)
  assert.doesNotMatch(fallback, /git diff|task_update/u)
})

test("current handoffs and delegated steps distinguish assignment from work; callbacks and reviews stay quiet", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "replace-filter" }
  const file = path.join(deskRoot, "water", "replace-filter", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const write = (body, status = "processing") => fs.writeFile(file, `---\nstatus: ${status}\n---\n${body}\n`)
  const call = { deskRoot, input }
  await write("**Next step:** Handed off to the installation worker for implementation.")
  const focused = await taskFocus(call)
  const resumed = await desk_context({ ...call, input: { ...input, token_budget: 200 } })
  assert.match(focused.before_editing, /handoff.*confirm/iu)
  assert.match(focused.before_handover, /each thing they asked for/u)
  assert.equal(resumed.task.before_editing, focused.before_editing)
  assert.equal(resumed.task.before_handover, focused.before_handover)
  assert.ok(resumed.budget.used_chars <= resumed.budget.char_budget)
  const callback = await taskFocus({ ...call, input: { ...input, turn_end: { kind: "done", shipped: "abc1234" } } })
  assert.equal(callback.before_editing, undefined)
  assert.equal(callback.before_handover, focused.before_handover)
  await fs.writeFile(file, "---\nstatus: processing\nupdated: 2001-01-01T00:00:00Z\n---\n**Next step:** Handed off to an installation worker.\n")
  assert.equal((await desk_context(call)).task.before_editing, undefined)
  const steps = "## Steps\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| fit-filter | - | pumps | in progress | task:water/install-kit |"
  await write(steps)
  assert.match((await taskFocus(call)).before_editing, /fit-filter.*delegated|delegated.*fit-filter/iu)
  const pair = `${steps}\n| raise-flag | - | flags | in progress | task:water/send-flag |`
  await write(`**Next step:** Work on raise-flag.\n\n${pair}`)
  assert.match((await taskFocus(call)).before_editing, /raise-flag/u)
  await write(pair)
  assert.equal((await taskFocus(call)).before_editing, undefined)
  for (const body of [steps.replace("in progress", "delivered"), steps.replace("water/install-kit", "water/replace-filter"),
    "**Next step:** Assigned to the reviewer for review.", "**Next step:** Review the implementation.\n\n" + steps,
    "## Progress log\n- 2025-01-01: Handed off to another worker.", "**Next step:** Build the filter."]) {
    await write(body)
    assert.equal((await taskFocus(call)).before_editing, undefined)
  }
  await write("**Next step:** Assigned to the installation worker.", "done")
  assert.equal((await taskFocus(call)).before_editing, undefined)
  await write("**Next step:** Assigned to the installation worker.")
  await fs.mkdir(path.join(deskRoot, "water", "_archive"))
  await fs.rename(path.dirname(file), path.join(deskRoot, "water", "_archive", input.slug))
  assert.equal((await desk_context(call)).task.before_editing, undefined)
})

test("only the latest implementation handoff counts, and a worker never gets its own assignment back as a conflict", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "replace-filter" }
  const dir = path.join(deskRoot, "water", "replace-filter")
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "task.md"), "---\nstatus: processing\n---\n**Next step:** Fit the filter.\n")
  const log = path.join(dir, "log.md")
  const call = { deskRoot, input }
  const date = new Date()
  const stamp = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16).replace("T", " ")
  const logEntry = (text, at = stamp) => fs.writeFile(log, `## ${at}\n\nChild session: private-worker\n\n${text}\n`)
  await logEntry("Assigned to install the filter.")
  const focus = await taskFocus(call)
  assert.match(focus.before_editing, /log.*confirm/iu)
  assert.doesNotMatch(focus.before_editing, /private-worker/u)
  assert.equal((await desk_context(call)).task.before_editing, focus.before_editing)
  assert.equal((await taskFocus({ ...call, env: { COPILOT_AGENT_SESSION_ID: "private-worker" } })).before_editing, undefined)
  assert.equal((await desk_context({ ...call, env: { AGENCY_SESSION_ID: "private-worker" } })).task.before_editing, undefined)
  for (const text of ["Delegated S2 to S4", "Assigned to implement flag mounting, then send for review.", "Implement flag mounting, then send for review."]) {
    await logEntry(text)
    assert.equal((await desk_context(call)).task.before_editing, focus.before_editing)
    assert.equal((await taskFocus(call)).before_editing, focus.before_editing)
  }
  for (const text of ["Assigned to review the filter.", "Assigned to verify the change.", "Delegated S2 to S4 for verification only.", "Verify flag mounting.", "Implementation finished.", "Build failed."]) {
    await logEntry(text)
    assert.equal((await desk_context(call)).task.before_editing, undefined)
  }
  await logEntry("Assigned to implement.", "2001-01-01 01:01")
  assert.equal((await taskFocus(call)).before_editing, undefined)
  assert.equal((await desk_context(call)).task.before_editing, undefined)
  await logEntry("Assigned to fit the filter.")
  await fs.writeFile(path.join(dir, "task.md"), "---\nstatus: processing\n---\n**Next step:** Review the filter.\n")
  assert.equal((await desk_context(call)).task.before_editing, undefined)
})

test("only an open implementation linked to this work prompts coordination, in the existing GitHub read", async () => {
  const deskRoot = await mkTempDeskRoot()
  const input = { track: "water", slug: "replace-filter" }
  const file = path.join(deskRoot, "water", "replace-filter", "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, "---\nstatus: processing\n---\n**Next step:** Fix sample/pumps#17.\n")
  const pr = { ...pull("OPEN"), number: 42, headRefName: "fix/issue-17" }
  const issue = { __typename: "Issue", state: "OPEN", closedByPullRequestsReferences: { nodes: [pr] } }
  let item = issue
  let calls = 0
  const gh = async (args) => {
    calls++
    assert.match(args[5], /closedByPullRequestsReferences\(first: \d+\)/u)
    const data = { l0: { issueOrPullRequest: item }, l1: { issueOrPullRequest: { ...pull("OPEN"), headRefName: "fix/another" } } }
    return { stdout: JSON.stringify({ data }) }
  }
  const call = { deskRoot, input, gh }
  const focused = await taskFocus(call)
  assert.match(focused.before_editing, /sample\/pumps#42.*coordinate/iu)
  assert.equal(calls, 1)
  await fs.writeFile(file, "---\nstatus: processing\n---\n**Next step:** Fix sample/pumps#17, using sample/pumps#88 for comparison.\n")
  assert.equal((await taskFocus(call)).before_editing, focused.before_editing)
  item = { ...issue, closedByPullRequestsReferences: { nodes: [] } }
  assert.equal((await desk_context(call)).task.before_editing, undefined, "the only open PR is for comparison")
  item = { ...pr, number: 17 }
  assert.match((await desk_context(call)).task.before_editing, /sample\/pumps#17/u)
  item = { ...pr, number: 17, headRefName: "review/issue-17" }
  assert.equal((await taskFocus(call)).before_editing, undefined)
  item = pull("MERGED", "2026-02-03T10:20:30Z")
  assert.equal((await taskFocus(call)).before_editing, undefined)
  item = { __typename: "Issue", state: "OPEN" }
  assert.equal((await taskFocus(call)).before_editing, undefined)
  await fs.writeFile(file, "---\nstatus: processing\n---\n## Outcome\nFix sample/pumps#17.\n")
  item = issue
  assert.match((await taskFocus(call)).before_editing, /sample\/pumps#42/u)
  item = { ...issue, closedByPullRequestsReferences: { nodes: [{ ...pr, repository: { nameWithOwner: "sample/valves" } }] } }
  assert.equal((await taskFocus(call)).before_editing, undefined)
  item = { ...issue, closedByPullRequestsReferences: { nodes: {} } }
  await fs.writeFile(file, "---\nstatus: processing\n---\n**Next step:** Handed off to another worker for sample/pumps#17.\n")
  assert.match((await taskFocus(call)).before_editing, /handoff/iu)
  await fs.writeFile(file, "---\nstatus: processing\n---\n**Next step:** Fix sample/pumps#17.\n")
  const priorCalls = calls
  const partial = await task_create({ ...call, input: { ...input, slug: "new-job", title: "New job", focus: true, body: "Fix sample/pumps#17" } })
  assert.equal(partial.status, "created")
  assert.equal(partial.before_editing, undefined)
  assert.equal(calls, priorCalls, "creating a card doesn't add a network round trip")
  const failed = await taskFocus({ ...call, gh: async () => { throw new Error("offline") } })
  assert.equal(failed.before_editing, undefined)
  assert.match(failed.settled_links.not_checked, /sample\/pumps#17/u)
  await fs.appendFile(file, "\n## Background\nFor comparison see sample/pumps#8.\n")
  assert.equal((await taskFocus({ ...call, gh: fakeGh() })).before_editing, undefined)
})

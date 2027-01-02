import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { hashOf } from "../../../../../plugins/desk/mcp/src/runtime/seats.js"
import { card, issue, pull, read, readBrief, redPull, reportBrief, until, world } from "./_work_helpers.js"

const skip = process.platform === "win32" && "the stand-in gh is a script with a shebang, and Windows can't pause a process"
const ID = "home/garden/shed"
const HASH = hashOf(ID).slice(0, 12)
const OPEN = card("shed", { steps: [["build", "pending", "—"]] })
// Appends a tick to its file until it's ended.
const ticking = (file) => ["node", "-e", `setInterval(() => require("fs").appendFileSync(${JSON.stringify(file)}, "."), 50)`]
// The same from a process group of its own, as agents start their commands.
const apart = (file) => ["node", "-e", `const { pid } = require("child_process").spawn(process.execPath, ${JSON.stringify(ticking(file).slice(1))}, { detached: true, stdio: "ignore" }); require("fs").writeFileSync(${JSON.stringify(`${file}.pid`)}, String(pid)); setInterval(() => {}, 1000)`]
const gone = (file) => { try { process.kill(Number(read(file)), 0); return false } catch { return true } }

test("the agent reads the whole private brief before acting, and the seat is free again when it ends", () => {
  const { dir, host, publish, refs } = world()
  publish({ shed: OPEN })
  const notes = path.join(dir, "notes.md")
  const extra = "Speak softly, 'please' {worker}.\n" + "Long instructions.\n".repeat(1600) + "lastwordjxq\n"
  writeFileSync(notes, extra)
  const record = path.join(dir, "record.json")
  const agent = [process.execPath, "-e", `
    ${readBrief}
    fs.writeFileSync(process.argv[2], JSON.stringify({ argv: process.argv, cwd: process.cwd(), file, brief }))
    process.exitCode = 3
  `, "{brief}", record, "{other}", "{worker}", "{id}"]
  const oak = host("oak", { brief: notes, agent })
  const run = oak.work("run", ID)
  assert.equal(run.status, 1, run.stderr)
  assert.match(run.stdout, /exit code 3/u)
  const { argv, cwd, file, brief } = JSON.parse(read(record))
  assert.ok(!argv.some((arg) => /lastwordjxq|Speak softly|garden|shed|step build|Your one piece/u.test(arg)), "the command line includes the brief or card words")
  assert.ok(file, "the prompt calls for a full read before any other action")
  assert.equal(argv[3], "{other}")
  assert.match(argv[4], /^oak-card-/u)
  assert.equal(path.basename(cwd), `card-${HASH}`)
  const saved = path.resolve(cwd, file)
  assert.equal(realpathSync(path.dirname(saved)), realpathSync(cwd))
  if (process.platform !== "win32") assert.equal(statSync(saved).mode & 0o777, 0o600)
  const template = readFileSync(new URL("../../../../../plugins/desk/mcp/src/runtime/work-brief.md", import.meta.url), "utf8")
  assert.equal(brief, `${template}\n${extra}`.replaceAll("{id}", ID).replaceAll("{card}", `card-${HASH}`).replaceAll("{worker}", argv[4]).replaceAll("{reason}", "step build is pending"))
  assert.match(brief, /assigned issue explicitly asks for that exact open pull request to be continued/u)
  assert.match(brief, /A mere mention or link isn't permission/u)
  assert.match(brief, /current GitHub account opened it[^]*head branch is in that pull request's repository, not a fork/u)
  assert.match(brief, /Claim the pull request and the issue it fixes[^]*refusal by another live worker means leave it to them/u)
  assert.match(brief, /Apply the live-worker check[^]*before changing or pushing anything/u)
  assert.match(brief, /person's stop or a still-unsettled rule, fault or risk[^]*even if you can't verify it/u)
  assert.match(brief, /Never force-push[^]*never open a second pull request just to settle a conflict/u)
  assert.match(brief, /Refused there a second time, stop[^]*Open a new one in its place only when you have no right to push there/u)
  assert.equal(refs(), "")
  const own = oak.work("run", ID, "--", "node", "-e", "console.log(process.argv.slice(1).join('|'))", "a b", "--config", "{brief}")
  assert.equal(own.status, 0, own.stderr)
  assert.match(own.stdout, /^a b\|--config\|\{brief\}$/mu)
})

test("a second machine is refused while the first works, and takes over once the first is gone", { skip }, async () => {
  const { dir, host, publish } = world()
  publish({ shed: OPEN })
  const file = path.join(dir, "ticks")
  const first = host("oak").start("run", ID, "--", ...ticking(file))
  await until(() => read(file), { say: () => first.text })
  const elm = host("elm")
  const refused = elm.work("run", ID, "--", "node", "-e", "console.log('ran')")
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, / oak /u)
  assert.doesNotMatch(refused.stdout, /ran/u)
  assert.match(elm.ready().waiting[0].reason, /oak/u)
  first.child.kill("SIGKILL")
  await until(() => elm.work("run", ID, "--", "node", "-e", "console.log('ran')").status === 0)
})

test("the agent of a killed worker ends with all it started, also while it stands still, and before the next one starts there", { skip }, async () => {
  const { dir, host, publish, desk } = world()
  publish({ shed: OPEN })
  const file = path.join(dir, "ticks")
  const oak = host("oak")
  const still = async () => { const was = read(file).length; await sleep(400); return read(file).length === was }
  const first = oak.start("run", ID, "--", ...apart(file))
  await until(() => read(file), { say: () => first.text })
  first.child.kill("SIGKILL")
  await until(() => oak.work("run", ID, "--", "node", "-e", "0").status === 0)
  assert.equal(gone(`${file}.pid`), true)

  const pid = path.join(dir, "pid")
  const second = oak.start("run", ID, "--", "node", "-e", `require("fs").writeFileSync(${JSON.stringify(pid)}, String(process.pid)); setInterval(() => require("fs").appendFileSync(${JSON.stringify(file)}, "."), 50)`)
  await until(() => read(pid), { say: () => second.text })
  await sleep(300)
  renameSync(desk, `${desk}.away`)
  await until(still)
  second.child.kill("SIGKILL")
  await until(() => gone(pid))
})

test("a card finished while its worker was taking the seat gets no agent", { skip }, () => {
  const { bin, host, publish, refs, desk, git } = world()
  publish({ shed: OPEN })
  const before = git("rev-parse", "main")
  publish({ shed: card("shed", { status: "done" }) })
  const done = git("rev-parse", "main")
  git("update-ref", "refs/heads/main", before)
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *" push "*) '${real}' --git-dir='${desk}' update-ref refs/heads/main ${done};; esac\nexec '${real}' "$@"\n`, { mode: 0o755 })
  const run = host("oak").work("run", ID, "--", "node", "-e", "console.log('ran')")
  assert.equal(run.status, 1)
  assert.match(run.stderr, /published card is done/u)
  assert.doesNotMatch(run.stdout, /ran/u)
  assert.equal(refs(), "")
})

test("a worker ends with its agent though something still holds the output, and outlives its own reader", { skip }, async () => {
  const { dir, host, publish } = world()
  publish({ shed: OPEN })
  const oak = host("oak")
  const held = oak.start("run", ID, "--", "node", "-e", `require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { detached: true, stdio: "inherit" }).unref()`)
  assert.equal(await Promise.race([held.ended, sleep(10_000)]), 0, held.text)
  const file = path.join(dir, "ticks")
  const talks = oak.start("run", ID, "--", "node", "-e", `setInterval(() => { console.log("."); require("fs").appendFileSync(${JSON.stringify(file)}, ".") }, 50)`)
  await until(() => read(file), { say: () => talks.text })
  talks.child.stdout.destroy()
  await sleep(500)
  assert.equal(talks.child.exitCode, null)
  talks.child.kill("SIGTERM")
  assert.equal(await talks.ended, 1)
})

test("an agent stands still while its machine can't show it's there, goes on after, and is ended once replaced", { skip }, async () => {
  const { dir, host, publish, desk } = world()
  publish({ shed: OPEN })
  const file = path.join(dir, "ticks")
  const oak = host("oak").start("run", ID, "--", ...apart(file))
  await until(() => read(file), { say: () => oak.text })
  const still = async () => { const was = read(file).length; await sleep(400); return read(file).length === was }
  renameSync(desk, `${desk}.away`)
  const away = Date.now()
  await until(still)
  assert.ok(Date.now() - away < 4000 + 400, "before anybody else could start")
  renameSync(`${desk}.away`, desk)
  await until(async () => !(await still()))

  oak.child.kill("SIGSTOP")
  const elm = host("elm")
  let next
  await until(async () => {
    next = elm.start("run", ID, "--", ...ticking(path.join(dir, "other")))
    return Promise.race([next.ended.then(() => false), until(() => read(path.join(dir, "other"))).then(() => true)])
  })
  oak.child.kill("SIGCONT")
  assert.equal(await oak.ended, 1)
  assert.match(oak.text, /another agent has it now/u)
  assert.equal(gone(`${file}.pid`), true)
  assert.equal(next.child.exitCode, null)
})

test("the agent is ended when the card is done or asks for something else, not for its own notes", { skip }, async () => {
  const { dir, host, publish } = world()
  publish({ shed: OPEN })
  const file = path.join(dir, "ticks")
  const oak = host("oak")
  const run = () => oak.start("run", ID, "--", ...ticking(file))
  let seen = run()
  await until(() => read(file), { say: () => seen.text })
  publish({ shed: card("shed", { steps: [["build", "in progress", "Half the wall stands"]], asked: "- [x] A blue door" }) })
  await sleep(1500)
  assert.equal(seen.child.exitCode, null)
  publish({ shed: card("shed", { steps: [["build", "in progress", "—"]], outcome: "> No, a green one!" }) })
  assert.equal(await seen.ended, 1)
  assert.match(seen.text, /asks for changed/u)
  writeFileSync(file, "")
  seen = run()
  await until(() => read(file), { say: () => seen.text })
  publish({ shed: card("shed", { status: "done" }) })
  assert.equal(await seen.ended, 1)
  assert.match(seen.text, /card is done/u)
  assert.match(oak.work("run", ID).stderr, /published card is done/u)
  // One that saved that itself and is still writing its last words. Desk asks it to archive the card too.
  for (const [id, last] of [[ID, "garden/shed"], ["home/desks/robin/garden/shed", "desks/robin/garden/_archive/shed"]]) {
    const first = id.replace("home/", "")
    writeFileSync(file, "")
    publish({ [`${first}/task.md`]: OPEN })
    seen = oak.start("run", id, "--", "node", "-e", `process.on("SIGTERM", () => setTimeout(() => process.exit(0), 500)); ${ticking(file)[2]}`)
    await until(() => read(file), { say: () => seen.text })
    publish({ [`${first}/task.md`]: null, [`${last}/task.md`]: card("shed", { status: "done" }) })
    assert.equal(await seen.ended, 0, seen.text)
    assert.doesNotMatch(seen.text, /Stopped/u)
  }
})

test("an issue or pull request is claimed first: a predecessor's claim is taken over, anybody else's means no agent", { skip }, () => {
  const { host, publish, refs } = world({ refs: { "o/r#1": issue("o/r#1") } })
  publish({ shed: OPEN })
  const claims = (holder) => ({
    claim: ["node", "-e", `console.error("held by ${holder}."); process.exit(1)`],
    takeOver: ["node", "-e", "console.log('took', ...process.argv.slice(1))", "{issue}", "{worker}", "{holder}"],
    agent: ["node", "-e", "console.log('ran')"],
  })
  const mine = `elm-card-${hashOf("o/r#1").slice(0, 12)}-0a1b`
  const over = host("oak", claims(mine)).work("run", "o/r#1")
  assert.equal(over.status, 0, over.stderr)
  assert.match(over.stderr, new RegExp(`took o/r#1 oak-card-\\S+ ${mine}`, "u"))
  const other = host("ash", claims("somebody-else")).work("run", "o/r#1")
  assert.equal(other.status, 1)
  assert.match(other.stderr, /somebody-else/u)
  assert.doesNotMatch(other.stdout, /ran/u)
  assert.equal(refs(), "")
  const box = host("box", { ...claims(mine), desks: [] }).work("run", "o/r#1", "--", "node", "-e", "0")
  assert.equal(host("box", { desks: [] }).work("run", "o/r#1", "--", "node", "-e", "0").status, 0)
  assert.equal(box.status, 1, "without a seat nobody can tell that the holder is gone")
})

test("a claim taken while looking for predecessor pushes prevents launch even without a handoff", { skip }, () => {
  const { dir, bin, host, publish, refs } = world()
  publish({ shed: card("shed", { next: "Fix o/r#1." }) })
  const later = path.join(dir, "later.json")
  writeFileSync(later, JSON.stringify({ refs: {}, claims: { "o/r#1": { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: robin -->" } } }))
  const git = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  writeFileSync(path.join(bin, "git"), `#!/bin/sh
case " $* " in *" ls-remote origin refs/pushes/${hashOf(ID)}/* "*) mv '${later}' '${dir}/github.json' ;; esac
exec '${git}' "$@"
`, { mode: 0o755 })
  const run = host("oak", { claims: "refs/ouro-claims/", agent: ["echo", "started"] }).work("run", ID)
  assert.equal(run.stdout, "")
  assert.match(run.stderr, /nothing to do now: .*robin.*o\/r#1/u)
  assert.equal(refs(), "")
})

test("a claim taken while preparing the private file still prevents launch", { skip }, () => {
  const { dir, host, publish, refs } = world()
  publish({ shed: card("shed", { next: "Fix o/r#1." }) })
  const oak = host("oak", { claims: "refs/ouro-claims/", agent: reportBrief })
  const take = path.join(dir, "take.cjs")
  writeFileSync(take, `
    const fs = require("node:fs"), open = fs.openSync
    fs.openSync = (file, ...args) => {
      const fd = open(file, ...args)
      if (String(file).includes(".brief-")) fs.writeFileSync(${JSON.stringify(path.join(dir, "github.json"))},
        JSON.stringify({ refs: {}, claims: { "o/r#1": { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: robin -->" } } }))
      return fd
    }
    require("node:module").syncBuiltinESMExports()
  `)
  oak.env.NODE_OPTIONS = `${oak.env.NODE_OPTIONS ?? ""} --require "${take}"`
  const run = oak.work("run", ID)
  assert.equal(run.stdout, "")
  assert.match(run.stderr, /nothing to do now: .*robin.*o\/r#1/u)
  assert.equal(refs(), "")
})

test("a claimed card leaves predecessor pushes alone, and a claim during handoff prevents launch", { skip }, () => {
  const { dir, desk, git, host, publish, refs, github } = world()
  publish({ shed: card("shed", { next: "Finish https://github.com/o/r/pull/1." }) })
  const push = `refs/pushes/${hashOf(ID)}/earlier/topic`
  const note = git("commit-tree", "HEAD^{tree}", "-m", JSON.stringify({ repo: desk, branch: "topic", fresh: true }))
  git("update-ref", push, note)
  const claimed = { refs: {}, claims: { "o/r#1": { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: robin -->" } } }
  const oak = host("oak", { claims: "refs/ouro-claims/", agent: ["echo", "started"] })
  github(claimed)
  assert.match(oak.work("run", ID).stderr, /nothing to do now: .*robin.*o\/r#1/u)
  assert.equal(git("for-each-ref", "refs/heads/topic"), "")
  assert.equal(git("rev-parse", push), note)
  assert.equal(refs(), "")
  github({})
  const later = path.join(dir, "later.json")
  writeFileSync(later, JSON.stringify(claimed))
  writeFileSync(path.join(desk, "hooks", "post-receive"), `#!/bin/sh\nif grep -q ' refs/heads/topic$'; then mv '${later}' '${dir}/github.json'; fi\n`, { mode: 0o755 })
  const run = oak.work("run", ID)
  assert.equal(git("log", "-1", "--format=%s", "topic"), "Hand this branch to its next worker")
  assert.equal(run.stdout, "")
  assert.match(run.stderr, /nothing to do now: .*robin.*o\/r#1/u)
  assert.equal(refs(), "")
})

test("a wait renewed on another machine while claiming an issue starts no agent and gives back the claim and seat", { skip }, () => {
  const id = "o/r#1"
  const wait = (runs) => `Waits for ${runs.map((run) => `https://github.com/o/r/actions/runs/${run}`).join(" and ")}.\nLook again by: 2099-01-05`
  const waiting = (...comments) => issue(id, { labels: ["waiting"], comments })
  const earlier = waiting(wait([10]))
  const { dir, bin, host, publish, refs, asked } = world({ issues: [earlier], refs: { [id]: earlier }, runs: { 10: "completed" } })
  publish({ shed: card("shed", { status: "done" }) })
  const claim = path.join(dir, "claim")
  const renewed = path.join(dir, "renewed.json")
  writeFileSync(renewed, JSON.stringify({ pulls: [], refs: { [id]: waiting(wait([10]), wait([11, 12])) }, runs: { 11: "queued", 12: "in_progress" } }))
  renameSync(path.join(bin, "gh"), path.join(bin, "api"))
  writeFileSync(path.join(bin, "gh"), `#!/bin/sh
if [ "$1" = api ]; then exec '${bin}/api' "$@"; fi
[ "$1" = ouro-pr ] && [ "$3" = 'o/r#1' ] && [ "$4" = --as ] && [ -n "$5" ] || exit 2
case "$2" in
  claim) echo "$5" > '${claim}' && mv '${renewed}' '${dir}/github.json' ;;
  release) [ "$(cat '${claim}')" = "$5" ] && echo released > '${claim}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 })
  const oak = host("oak", { issues: "org:o", claim: ["gh", "ouro-pr", "claim", "{issue}", "--as", "{worker}"], agent: ["node", "-e", "console.log('started')"] })
  const [selected] = oak.ready().ready
  assert.equal(selected.reason, "what it waited for has come")
  const run = oak.work("run", selected.id, "--reason", selected.reason)
  assert.doesNotMatch(run.stdout, /started/u)
  assert.equal(run.status, 1, run.stderr)
  assert.match(run.stderr, /nothing to do now: it waits for o\/r\/actions\/runs\/11 .* and o\/r\/actions\/runs\/12/u)
  assert.match(asked(), /runs\/11\n.*runs\/12/u)
  assert.equal(read(claim), "released\n")
  assert.equal(refs(), "")
})

test("run checks the issue and its targets even without a desk, and passes on the current reason and earlier tries", { skip }, () => {
  const id = "o/r#1"
  const { host, github } = world()
  const box = host("box", { desks: [], issues: "org:o", agent: ["node", "-e", `${readBrief} console.log('started', brief)`, "{brief}"] })
  const run = () => box.work("run", id, "--reason", "its date has come. The last 2 tries got no further")
  const held = (state, why) => {
    github(state)
    const result = run()
    assert.equal(result.status, 1, result.stderr)
    assert.doesNotMatch(result.stdout, /started/u)
    assert.match(result.stderr, why)
  }
  held({ refs: { [id]: issue(id, { state: "CLOSED" }) } }, /nothing to do now: .*closed/u)
  held({ refs: { [id]: issue(id, { labels: ["blocked"] }) } }, /it is labelled blocked/u)
  held({ down: true }, /nothing to do now: GitHub couldn't be read/u)
  const waiting = issue(id, { labels: ["waiting"], body: "Waits for #2 to close. Look again by: 2099-01-05" })
  held({ refs: { [id]: waiting }, unsure: ["o/r#2"] }, /o\/r#2 .*GitHub couldn't be read/u)
  const linked = issue(id, { pulls: [pull("o/r#3")] })
  held({ refs: { [id]: linked, "o/r#3": pull("o/r#3", { autoMergeRequest: {} }) } }, /o\/r#3 fixes it and merges by itself/u)
  github({ refs: { [id]: waiting, "o/r#2": issue("o/r#2", { state: "CLOSED" }) } })
  assert.match(run().stdout, /opened:\*\* what it waited for has come\. The last 2 tries got no further\./u)
  github({ refs: { [id]: linked, "o/r#3": pull("o/r#3", { mergeable: "CONFLICTING" }) } })
  assert.match(run().stdout, /opened:\*\* o\/r#3 for it has a conflict\. The last 2 tries got no further\./u)
  github({ refs: { [id]: issue(id) } })
  assert.match(run().stdout, /opened:\*\* an open issue nobody has a card for\. The last 2 tries got no further\./u)
  github({ refs: { [id]: pull(id) } })
  assert.match(box.work("run", id, "--reason", "our pull request has a conflict").stdout, /opened:\*\* our pull request has a conflict\./u)
})

test("a required failure on the issue's branch beats a moving fix, and only current fixes supply the reason", { skip }, () => {
  const id = "o/r#3"
  const moving = pull("o/r#4", { autoMergeRequest: {} })
  const failed = redPull("o/r#5", "ERROR", { headRefName: `card-${hashOf(id).slice(0, 12)}` })
  const open = issue(id, { pulls: [moving] })
  const { host, publish, github } = world()
  publish({ shed: card("shed", { status: "done" }) })
  const agent = reportBrief
  const oak = host("oak", { issues: "org:o", agent })
  const box = host("box", { desks: [], issues: "org:o", claim: ["true"], release: ["echo", "released"], agent })
  github({ issues: [issue(id)] })
  const earlier = oak.ready().ready[0]
  github({ issues: [open], pulls: [moving, failed], refs: { [id]: open, "o/r#4": moving, "o/r#5": failed }, checks: { "o/r#5": [{ isRequired: true, state: "ERROR" }] } })
  const selected = oak.ready().ready.find((item) => item.id === id)
  const run = (on, { reason }) => on.work("run", id, "--reason", `${reason}. The last 2 tries got no further`)
  for (const [on, choice] of [[oak, earlier], [oak, selected], [box, selected]]) {
    const result = run(on, choice)
    assert.match(result.stdout, /opened:\*\* o\/r#5 for it failed a check\. The last 2 tries got no further\./u)
    assert.doesNotMatch(result.stderr, /released/u)
  }
  github({ refs: { [id]: open, "o/r#4": moving } })
  assert.match(run(box, selected).stderr, /released\n.*merges by itself/u)
  github({ refs: { [id]: open }, noPulls: true })
  assert.match(run(box, selected).stderr, /released\n.*nothing to do now: GitHub couldn't be read/u)
  github({ refs: { [id]: issue(id), "o/r#5": pull("o/r#5", { state: "CLOSED" }) } })
  const plain = /opened:\*\* an open issue nobody has a card for\. The last 2 tries got no further\./u
  assert.match(run(host("manual", { desks: [], agent }), selected).stdout, plain)
  github({ pulls: [moving], refs: { [id]: issue(id), "o/r#4": moving } })
  assert.match(run(oak, { reason: "o/r#4 for it has a conflict" }).stdout, plain)
})

test("a cloud draft linked or pushed since selection counts, unless our own worker pushed it", { skip }, () => {
  const id = "o/r#3"
  const { dir, host, github } = world({ issues: [issue(id)] })
  const config = { desks: [], issues: "org:o", claim: ["true"], release: ["echo", "released"], agent: reportBrief }
  const box = host("box", config)
  const [selected] = box.ready().ready
  const run = (on) => on.work("run", id, "--reason", selected.reason)
  const draft = pull("o/r#5", { isDraft: true, headRefName: "copilot/fix-3", body: "> This is for https://github.com/o/r/issues/3" })
  const refs = { [id]: issue(id) }
  github({ refs, pulls: [{ ...draft, autoMergeRequest: {} }] })
  assert.match(run(box).stderr, /released\n.*o\/r#5 fixes it and merges by itself/u)
  github({ refs, pulls: [draft] })
  assert.match(run(box).stdout, /o\/r#5 for it is open and nothing will merge it/u)
  const committedDate = new Date().toISOString()
  const pulls = [{ ...draft, commits: { nodes: [{ commit: { committedDate } }] } }]
  github({ refs, pulls })
  assert.match(run(box).stderr, /released\n.*somebody changed it less than two hours ago/u)
  const oak = host("oak", { ...config, claims: "refs/ouro-claims/" })
  github({ refs, pulls, noClaims: true })
  assert.match(run(oak).stderr, /released\n.*GitHub couldn't be read/u)
  github({ refs, pulls, claims: { [id]: { committedDate, message: `<!-- ouro-claim: oak-card-${hashOf(id).slice(0, 12)}-1 -->` } } })
  assert.match(run(oak).stdout, /o\/r#5 for it is open and nothing will merge it/u)

  // Giving the claim back afterwards doesn't make the push somebody else's.
  const gaveBack = { committedDate, message: `<!-- ouro-claim-release: oak-card-${hashOf(id).slice(0, 12)}-1 -->` }
  const earlier = (ms) => new Date(Date.parse(committedDate) - ms).toISOString()
  github({ refs, pulls, claims: { [id]: { ...gaveBack, parents: { nodes: [{ committedDate, message: `<!-- ouro-claim: oak-card-${hashOf(id).slice(0, 12)}-1 -->` }] } } } })
  assert.match(run(oak).stdout, /o\/r#5 for it is open and nothing will merge it/u)
  github({ refs, pulls, claims: { [id]: { ...gaveBack, committedDate: earlier(1000), parents: { nodes: [{ committedDate: earlier(2000), message: `<!-- ouro-claim: oak-card-${hashOf(id).slice(0, 12)}-1 -->` }] } } } })
  assert.match(run(oak).stderr, /released\n.*somebody changed it less than two hours ago/u)
  github({ refs, pulls, claims: { [id]: { ...gaveBack, parents: { nodes: [{ committedDate: new Date(Date.parse(committedDate) + 1000).toISOString(), message: `<!-- ouro-claim: oak-card-${hashOf(id).slice(0, 12)}-1 -->` }] } } } })
  assert.match(run(oak).stderr, /released\n.*somebody changed it less than two hours ago/u)

  // It may have claimed the issue in a comment.
  github({ refs: { [id]: issue(id, { comments: [{ body: `<!-- ouro-claim: oak-card-${hashOf(id).slice(0, 12)}-1 -->`, updatedAt: committedDate, viewerDidAuthor: true }] }) }, pulls })
  assert.match(run(oak).stdout, /o\/r#5 for it is open and nothing will merge it/u)
  const inComments = ["ouro-claim", "ouro-claim-release"].map((mark) => ({ body: `<!-- ${mark}: oak-card-${hashOf(id).slice(0, 12)}-1 -->`, updatedAt: committedDate, viewerDidAuthor: true }))
  github({ refs: { [id]: issue(id, { comments: inComments }) }, pulls })
  assert.match(run(oak).stdout, /o\/r#5 for it is open and nothing will merge it/u)

  const claim = ["node", "-e", `const fs = require("fs"), file = process.argv[1], data = JSON.parse(fs.readFileSync(file))
    data.claims = { "o/r#3": { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: " + process.argv[2] + " -->", parents: { nodes: Object.values(data.claims ?? {}) } } }
    fs.writeFileSync(file, JSON.stringify(data))`, path.join(dir, "github.json"), "{worker}"]
  const manual = host("ash", { ...config, issues: undefined, claim, claims: "refs/ouro-claims/" })
  const check = () => manual.work("run", id, "--reason", "o/r#5 for it failed a check")
  github({ refs: { ...refs, "o/r#5": pulls[0] } })
  assert.match(check().stderr, /released\n.*somebody changed it less than two hours ago/u)
  const previous = (offset) => github({ refs: { ...refs, "o/r#5": pulls[0] }, claims: { [id]: { committedDate: new Date(Date.parse(committedDate) + offset).toISOString(), message: `<!-- ouro-claim: oak-card-${hashOf(id).slice(0, 12)}-1 -->` } } })
  previous(1000)
  assert.match(check().stderr, /released\n.*somebody changed it less than two hours ago/u)
  previous(-1000)
  assert.match(check().stdout, /o\/r#5 for it is open and nothing will merge it/u)
  github({ refs: { ...refs, "o/r#5": { ...draft, autoMergeRequest: {} } } })
  assert.match(check().stderr, /released\n.*merges by itself/u)
  github({ refs: { ...refs, "o/r#5": draft } })
  assert.match(check().stdout, /o\/r#5 for it is open and nothing will merge it/u)
  github({ refs, unsure: ["o/r#5"] })
  assert.match(check().stderr, /released\n.*GitHub couldn't be read/u)
})

test("an agent that ends by itself gives its claim back, unless the claim waits, somebody else has it, or its folder still holds work", { skip }, async (t) => {
  const id = "o/r#4"
  const { dir, host, github } = world()
  const project = path.join(dir, "project.git")
  for (const args of [["init", "-q", "--bare", "-b", "main", project], ["clone", "-q", project, path.join(dir, "first")], ["-C", path.join(dir, "first"), "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "first"], ["-C", path.join(dir, "first"), "push", "-q", "origin", "HEAD:main"]]) assert.equal(spawnSync("git", args).status, 0)
  // Keeps the claim where the stand-in gh reads it.
  const claim = ["node", "-e", `const fs = require("fs"), [file, worker] = process.argv.slice(1), data = JSON.parse(fs.readFileSync(file))
    data.claims = { "${id}": { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: " + worker + " -->", parents: { nodes: [] } } }
    fs.writeFileSync(file, JSON.stringify(data))`, path.join(dir, "github.json"), "{worker}"]
  const run = (code, config = {}) => {
    github({ refs: { [id]: pull(id) } })
    const agent = ["node", "-e", `const fs = require("fs"), { spawn, spawnSync } = require("child_process"), [file, project] = process.argv.slice(1)
      const say = (message) => { const data = JSON.parse(fs.readFileSync(file)); data.claims["${id}"].message = message; fs.writeFileSync(file, JSON.stringify(data)) }
      ${code}`, path.join(dir, "github.json"), project]
    return host("oak", { desks: [], claims: "refs/ouro-claims/", claim, release: ["echo", "gave back {issue} as {worker}: {why}"], agent, ...config }).work("run", id)
  }
  const folder = `card-${hashOf(id).slice(0, 12)}`
  const freed = new RegExp(`gave back o/r#4 as oak-alone-\\S+: The agent has ended.* ${folder} stays on oak`, "u")
  const keeps = (got, why) => {
    assert.match(got.stderr, why)
    assert.doesNotMatch(got.stderr, /gave back/u)
  }
  assert.match(run(`spawnSync("git", ["clone", "-q", project, "code"])`).stderr, freed)
  const failed = run("process.exitCode = 3")
  assert.match(failed.stderr, freed)
  assert.match(failed.stdout, /exit code 3/u)
  const refused = run("", { release: ["node", "-e", "console.error('no network'); process.exit(1)"] })
  assert.equal(refused.status, 0, refused.stderr)
  assert.match(refused.stderr, /keeps its claim on o\/r#4: no network/u)

  keeps(run("say(`<!-- ouro-claim: {worker} -->\\n\\nWaiting for the release\\nLook again by: 2099-01-01T00:00Z`)"), /it says what it waits for/u)
  keeps(run("say(`<!-- ouro-claim: somebody-else -->\\n\\nTakes over from {worker}.`)"), /GitHub doesn't show it as this worker's claim/u)
  const stopped = run("process.kill(process.pid, 'SIGKILL')")
  assert.equal(stopped.status, 1)
  assert.doesNotMatch(stopped.stderr, /gave back/u)
  const helper = path.join(dir, "helper")
  const end = () => { if (read(helper) && !gone(helper)) process.kill(Number(read(helper)), "SIGKILL") }
  t.after(end)
  const helping = (stdio) => `const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "${stdio}" }); fs.writeFileSync(${JSON.stringify(helper)}, String(helper.pid)); helper.unref()`
  keeps(run(helping("ignore")), /a process still works in it/u)
  end()
  keeps(run(`${helping("inherit")}; process.exit()`), /something its agent started may still be at work/u)
  end()
  // The next one goes on in the same folder, where the clone still is.
  keeps(run(`fs.writeFileSync("code/new", "x")`), /code has uncommitted changes/u)
  keeps(run(`fs.rmSync("code/new"); spawnSync("git", ["-C", "code", "remote", "set-url", "origin", project + "-gone"])`), /a remote of its folder can't be read/u)
  keeps(run(`fs.writeFileSync("code/.git/HEAD", "")`), /can't be read by Git/u)
})

test("a claim is given back with the standard command, but not once somebody has the seat or nobody can tell who does", { skip }, () => {
  const id = "o/r#4"
  const { dir, host, publish, github, desk, git } = world()
  publish({ shed: OPEN })
  const log = path.join(dir, "github.json.log")
  const run = (code) => {
    github({ refs: { [id]: pull(id) } })
    writeFileSync(log, "")
    const agent = ["node", "-e", `const fs = require("fs"), { execFileSync } = require("child_process"), [file, worker, desk] = process.argv.slice(1), data = JSON.parse(fs.readFileSync(file))
      data.claims = { "${id}": { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: " + worker + " -->", parents: { nodes: [] } } }
      fs.writeFileSync(file, JSON.stringify(data))
      ${code}`, path.join(dir, "github.json"), "{worker}", desk]
    // The seat is shown so seldom that only the last look before the release can notice.
    return host("oak", { heartbeatSeconds: 180, staleSeconds: 600, claim: ["gh", "ouro-pr", "claim", "{issue}", "--as", "{worker}"], agent }).work("run", id)
  }
  const free = run("")
  assert.equal(free.status, 0, free.stderr)
  assert.match(read(log), /^ouro-pr release o\/r#4 --as oak-card-/mu)

  const other = git("commit-tree", "main^{tree}", "-m", JSON.stringify({ session: "other", host: "elm" }))
  const taken = run(`const git = (...args) => execFileSync("git", ["--git-dir", desk, ...args], { encoding: "utf8" }).trim()
      git("update-ref", git("for-each-ref", "--format=%(refname)", "refs/seats/"), "${other}")`)
  assert.doesNotMatch(read(log), /ouro-pr release/u)
  assert.doesNotMatch(taken.stderr, /keeps its claim/u)
  git("update-ref", "-d", git("for-each-ref", "--format=%(refname)", "refs/seats/"))

  const unsure = run("fs.renameSync(desk, desk + '.away')")
  assert.match(unsure.stderr, /keeps its claim on o\/r#4: nobody can tell whether this worker still has its seat/u)
  assert.doesNotMatch(read(log), /ouro-pr release/u)
})

test("run reads past the first page of an issue's labels, comments and fixes, and waits when a page can't be read", { skip }, () => {
  const id = "o/r#1"
  const { host, github } = world()
  const box = host("box", { desks: [], claim: ["true"], release: ["echo", "released"], agent: ["echo", "started"] })
  const run = (extra, more = {}) => {
    github({ refs: { [id]: issue(id, extra), "o/r#2": pull("o/r#2", { autoMergeRequest: {} }) }, ...more })
    return box.work("run", id)
  }
  const labels = Array(100).fill("task")
  const comments = Array(100).fill("Still checking.")
  const pulls = Array(100).fill(pull("o/r#9"))
  for (const [result, why] of [
    [run({ labels: [...labels, "blocked"] }), /labelled blocked/u],
    [run({ labels: ["waiting"], comments: ["Look again by: 2099-01-05", ...comments] }), /waits for 2099/u],
    [run({ pulls: [...pulls, pull("o/r#2")] }), /o\/r#2 fixes it/u],
    [run({ labels: [...labels, "bug"] }, { noMore: true }), /GitHub couldn't be read/u],
  ]) {
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, why)
    assert.match(result.stderr, /released/u)
    assert.doesNotMatch(result.stdout, /started/u)
  }
  const ready = run({ labels: ["waiting"], comments: ["Look again by: 2099-01-05", ...comments, "Look again by: 2026-01-05"] })
  assert.match(ready.stdout, /started/u)
  assert.doesNotMatch(ready.stderr, /released/u)
})

test("when GitHub can't be read, a card and a claimed issue both wait, even if giving back the claim fails", { skip }, () => {
  const { host, publish, refs } = world({ down: true })
  publish({ shed: card("shed", { next: "Waits for o/r#1 to close" }) })
  const claim = ["sh", "-c", 'echo "claimed $1"', "claim", "{worker}"]
  const agent = ["node", "-e", "console.log('started')"]
  const check = (id, release) => {
    const run = host("oak", { claim, release, agent }).work("run", id)
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, /nothing to do now: .*GitHub couldn't be read/u)
    assert.doesNotMatch(run.stdout, /started/u)
    assert.equal(refs(), "")
    return run.stderr
  }
  assert.doesNotMatch(check(ID), /claimed/u)
  assert.match(check("o/r#1", ["echo", "released", "{worker}", "{issue}"]), /claimed (oak-card-\S+)\nreleased \1 o\/r#1/u)
  assert.match(check("o/r#1", ["false"]), /claim couldn't be released: the release command failed.*retry .* as oak-card-/u)
  assert.match(check("o/r#1", ["/no/such/release"]), /claim couldn't be released: .*ENOENT.*retry .* as oak-card-/u)
  assert.match(check("o/r#1"), /no release command is configured.*release oak-card-/u)
})

test("an agent on a card or an issue is told to stop when everything is stopped", { skip }, async () => {
  const { host, publish } = world()
  publish({ a: card("a", { steps: [["build", "pending", "—"]] }) })
  const oak = host("oak")
  const agent = ["--", "node", "-e", "process.on('SIGTERM', () => { console.log('pushed'); process.exit(0) }); console.log('up'); setInterval(() => {}, 1000)"]
  const runs = ["home/garden/a", "o/r#1"].map((id) => oak.start("run", id, ...agent))
  for (const run of runs) await until(() => run.text.includes("up"), { say: () => run.text })
  publish({ "_meta/work-stopped.md": "Robin: stop" })
  for (const run of runs) {
    assert.equal(await run.ended, 1)
    assert.match(run.text, /pushed[^]*Robin: stop/u)
  }
})

test("work nobody can start is refused with what's wrong", { skip }, () => {
  const { host, publish, desk, refs } = world()
  publish({ shed: OPEN })
  const say = (one, id) => { const run = one.work("run", id); assert.equal(run.status, id === "o/r#1" ? run.status : 1); assert.notEqual(run.status, 0); return run.stderr }
  const oak = host("oak")
  assert.match(say(oak, "elsewhere/garden/shed"), /no desk in the config has it/u)
  assert.match(say(oak, "home/garden/none"), /not on the desk/u)
  assert.match(say(host("elm", { claim: ["/no/such/claim"] }), "o/r#1"), /no\/such\/claim/u)
  const ash = host("ash", { agent: ["/no/such/agent"] }).work("run", ID)
  assert.equal(ash.status, 1)
  assert.match(ash.stderr, /couldn't be started, because the program \/no\/such\/agent didn't run: .*ENOENT/u)
  assert.equal(refs(), "")
  renameSync(desk, `${desk}.away`)
  assert.match(say(oak, ID), /nobody can tell who has it/u)
})

test("no agent starts when somebody took the seat during a slow claim", { skip }, () => {
  const { host, publish, desk } = world({ refs: { "o/r#1": issue("o/r#1") } })
  publish({ shed: OPEN })
  const take = `sleep 1; export GIT_DIR='${desk}'; new=$(git -c user.name=T -c user.email=t@example.invalid commit-tree 'main^{tree}' -m '{"session":"other","host":"elm"}'); git for-each-ref --format='%(refname)' refs/seats/ | while read -r ref; do git update-ref $ref $new; done`
  assert.equal(host("elm", { claim: ["sh", "-c", "sleep 1"] }).work("run", "o/r#1").status, 0)
  const run = host("oak", { claim: ["sh", "-c", take], agent: ["node", "-e", "console.log('ran')"] }).work("run", "o/r#1")
  assert.equal(run.status, 1)
  assert.match(run.stderr, /may have taken it before the agent started/u)
  assert.doesNotMatch(run.stdout, /ran/u)
})

test("no agent starts when everything was stopped during a slow claim", { skip }, () => {
  const { dir, host, publish, desk, refs } = world({ refs: { "o/r#1": issue("o/r#1") } })
  publish({ shed: OPEN })
  const stop = `git clone -q '${desk}' '${dir}/other' && cd '${dir}/other' && mkdir _meta && echo 'Robin: stop' > _meta/work-stopped.md && git add -A && git -c user.name=T -c user.email=t@example.invalid commit -qm stop && git push -q`
  const run = host("oak", { claim: ["sh", "-c", stop], agent: ["node", "-e", "console.log('ran')"] }).work("run", "o/r#1")
  assert.equal(run.status, 1)
  assert.match(run.stderr, /Robin: stop/u)
  assert.doesNotMatch(run.stdout, /ran/u)
  assert.equal(refs(), "")
})

test("an agent that prints nothing for too long is ended, and one told to stop keeps its seat and its time to save until it's gone", { skip }, async () => {
  const { dir, host, publish } = world()
  publish({ shed: OPEN })
  const quiet = host("oak", { silentSeconds: 1, agent: ["node", "-e", "setInterval(() => {}, 1000)"] }).work("run", ID)
  assert.equal(quiet.status, 1)
  assert.match(quiet.stdout, /printed nothing/u)
  const run = host("elm").start("run", ID, "--", "node", "-e", "process.once('SIGTERM', () => { console.log('pushing'); process.on('SIGTERM', () => process.exit(7)); setInterval(() => { if (require('fs').existsSync(process.argv[1])) { console.log('pushed'); process.exit(0) } }, 100) }); console.log('up'); setInterval(() => {}, 1000)", path.join(dir, "through"))
  await until(() => run.text.includes("up"), { say: () => run.text })
  run.child.kill("SIGTERM")
  await until(() => run.text.includes("pushing"), { say: () => run.text })
  run.child.kill("SIGTERM")
  const oak = host("oak")
  oak.ready()
  await sleep(4500)
  assert.match(oak.work("run", ID, "--", "node", "-e", "0").stderr, /an agent on elm has it/u)
  writeFileSync(path.join(dir, "through"), "")
  assert.equal(await run.ended, 1)
  assert.match(run.text, /pushed/u)
})

test("a worker stays until what its agent saved last is published, and otherwise every machine waits before the next try", { skip }, () => {
  const { dir, host, publish, desk, git } = world()
  publish({ shed: OPEN })
  const local = path.join(dir, "local")
  spawnSync("git", ["clone", "-q", desk, local])
  const save = `cd '${local}' && echo More. >> garden/shed/task.md && git -c user.name=T -c user.email=t@example.invalid commit -qam more`
  const own = { desks: [{ name: "home", repo: desk, branch: "main", local }], retrySeconds: 30 }
  const late = host("oak", { ...own, savedSeconds: 30 }).work("run", ID, "--", "sh", "-c", `${save}; (sleep 1; git push -q) &`)
  assert.equal(late.status, 0, late.stderr)
  assert.match(git("show", "main:garden/shed/task.md"), /More/u)
  const silent = host("fir", { ...own, savedSeconds: 30, silentSeconds: 1, agent: ["sh", "-c", `trap "${save.replace("More.", "Last.")}; (sleep 2; git push -q) & exit 0" TERM; while [ -d "$DESK_TEST_WORK_PROCESSES" ]; do sleep 0.2; done`] }).work("run", ID)
  assert.match(silent.stdout, /printed nothing/u)
  assert.match(git("show", "main:garden/shed/task.md"), /Last/u)
  const oak = host("oak", { ...own, savedSeconds: 1 })
  for (const [end, said] of [["exit 0", /Stopped: it ended, and what it saved on its card last isn't published/u], ["kill -9 $$", /its agent was killed, and what it saved/u]]) {
    const run = oak.work("run", ID, "--", "sh", "-c", `${save}; ${end}`)
    assert.equal(run.status, 1)
    assert.match(run.stdout, said)
    assert.match(host("elm", { retrySeconds: 30 }).ready().waiting[0].reason, /retry at/u)
  }
})

test("the brief says why the agent was opened, and that the one before went silent", { skip }, async () => {
  const { dir, host, publish } = world({ refs: { "o/r#1": issue("o/r#1") } })
  publish({ shed: card("shed", { next: "Water it. Look again by: 2026-12-02" }) })
  const oak = host("oak", { agent: reportBrief })
  assert.match(oak.work("run", ID).stdout, /opened:\*\* the next step waited, and its date has come\.\n/u)
  assert.match(oak.work("run", ID, "--reason", "the next step can be done. The last 3 tries got no further").stdout, /opened:\*\* the next step waited, and its date has come\. The last 3 tries got no further\.\n/u, "what the card says now counts")
  assert.match(oak.work("run", "o/r#1", "--reason", "it costs $& now").stdout, /opened:\*\* it costs \$& now\.\n/u)
  assert.match(oak.work("run", "o/r#1").stdout, /opened:\*\* somebody started you by hand\.\n/u)
  const file = path.join(dir, "ticks")
  const first = oak.start("run", ID, "--", ...ticking(file))
  await until(() => read(file), { say: () => first.text })
  first.child.kill("SIGKILL")
  const next = await until(() => { const run = oak.work("run", ID); return run.status === 0 && run.stdout })
  assert.match(next, /its date has come\. The worker before you went silent\.\n/u)
})

test("no agent starts on a card that only waits, and one that was finished leaves no marker, however its agent ended", { skip }, () => {
  const { dir, host, publish, refs, desk } = world()
  publish({ shed: card("shed", { next: "Water it. Waits for 2099-01-05" }) })
  const oak = host("oak", { agent: ["node", "-e", "console.log('ran')"] })
  const run = oak.work("run", ID)
  assert.match(run.stderr, /nothing to do now: the next step waits for 2099/u)
  assert.doesNotMatch(run.stdout, /ran/u)
  assert.equal(refs(), "")
  publish({ shed: OPEN })
  const local = path.join(dir, "local")
  spawnSync("git", ["clone", "-q", desk, local])
  const done = `cd '${local}' && sed -i.old 's/^status: .*/status: done/' garden/shed/task.md && git -c user.name=T -c user.email=t@example.invalid commit -qam done && git push -q`
  const slow = host("elm", { heartbeatSeconds: 60, staleSeconds: 600 })
  assert.match(slow.work("run", ID, "--", "sh", "-c", `${done}; kill -9 $$`).stdout, /its agent was killed/u)
  assert.equal(refs(), "")
})

test("run asks again about a pull request GitHub hasn't checked for a conflict before it starts an agent", { skip }, () => {
  const { host, publish, github } = world()
  const oak = host("oak", { issues: "org:o", agent: reportBrief })
  publish({ shed: card("shed", { steps: [["land", "in review", "https://github.com/o/r/pull/11"]] }) })
  const undecided = pull("o/r#11", { autoMergeRequest: { enabledAt: "x" }, mergeable: "UNKNOWN" })
  const state = { refs: { "o/r#1": issue("o/r#1", { pulls: [{ number: 11, repository: { nameWithOwner: "o/r" } }] }), "o/r#11": undecided } }
  github(state)
  for (const id of [ID, "o/r#1"]) assert.match(oak.work("run", id).stderr, /nothing to do now: .*GitHub can't tell yet whether it has a conflict/u)
  github({ ...state, decided: { "o/r#11": { mergeable: "CONFLICTING" } } })
  for (const id of [ID, "o/r#1"]) assert.match(oak.work("run", id).stdout, /o\/r#11 (?:for it )?has a conflict/u)
})

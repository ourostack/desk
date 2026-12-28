// Cards that wait for a hold are listed at session boot and in desk_status until their next step stops waiting (ourostack/desk#3718).
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { activeTasks } from "../../../../../plugins/desk/mcp/src/desk/active-tasks.js"
import { HOLD_FIX, bodyWaitsForHold, holdWait, holdWaits } from "../../../../../plugins/desk/mcp/src/desk/hold-waits.js"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"

const waits = (next) => holdWait({ next_step: next, blocker: null })

test("a next step that waits for a hold is found, however it is worded", () => {
  for (const next of [
    "ON HOLD until Marlow lifts the records hold: remove the old cache.",
    "Once Alex says the evidence hold is lifted: the clean-up on the build machine.",
    "Records hold since 2026-11-12, in Marlow's wording. Delete no logs.",
    "Only after the existing evaluation hold is lifted, run the new examples.",
    "When an explicit decision lifts the evaluation hold, verify the base.",
    "The hold ended on 14 November: only deleting still waits.",
    "Wait only for Alex's word that old files may be deleted. Alex ended the rest of the hold on 14 November.",
    "Waiting for the legal hold to end.",
    "Wait for the records hold to end.",
    "Waiting until the deletion hold ends.",
    "Blocked by the hold.",
    "Paused by the hold Marlow called.",
    "Delete nothing while the hold is on.",
    "The hold is still on; clean up afterwards.",
    "Under the preservation hold, so no clean-up yet.",
    "Nothing to do yet: still under the records hold.",
    "Under the hold Marlow called, delete nothing.",
    "Under the hold builds need to stay.",
    "Delete nothing until the hold has been lifted.",
  ]) assert.notEqual(waits(next), null, next)
})

test("a hold that is over, a note about one, and the everyday verb aren't waits", () => {
  for (const next of [
    "Run it on the build machine. It can now: the hold ended on 14 November.",
    "New lanes can start again: Alex ended the hold on 14 November. Moving means a push.",
    "Install the release (checked 2026-11-14: the hold's end, Alex 2026-11-14: only deleting waits). Then time it.",
    "Merge when the conditions hold, and check the release holds it.",
    "Wait for the review, then hold a check-in.",
    "Take the note out of the hold section.",
    "The hold is over: clear the old builds.",
    "No longer on hold: ship it.",
    "Now that the hold is over, clear the old builds.",
    "Fix the bug where the phone call drops when on hold.",
    "It fires only after a hold of 500 ms.",
    "Ship once the conditions hold.",
    "Put the list under the hold section.",
    "Under the hold section, add the list.",
    "Under the hold list, add a count.",
    "Under the hold we removed nothing.",
    "Check the copies made under the records hold.",
    "Under the records hold that ended on 14 November nothing was lost.",
    "Hold the meeting, then ship it.",
    null,
  ]) assert.equal(waits(next), null, String(next))
})

test("the blocker and a blocked step's reason count too, and a long wait is quoted from the wait on", () => {
  assert.equal(holdWait({ next_step: "Ship it.", blocker: "on hold until Alex answers" }), "on hold until Alex answers")
  assert.equal(holdWait({ next_step: null, blocker: null, steps: { blocked: [{ id: "a", reason: "needs a key" }, { id: "b", reason: "waiting for the hold to end" }] } }), "waiting for the hold to end")
  for (const blocker of ["The hold to be lifted.", "Marlow to end the records hold.", "A hold Marlow called.", "The hold has not ended yet.", "The hold hasn't ended.", "a review; the evidence hold", "Marlow to call off the hold.", "Word from Marlow that the hold has ended."]) assert.equal(holdWait({ next_step: "Ship it.", blocker }), blocker)
  for (const blocker of ["Review from Alex, the hold ended on 14 November.", "Alex ended the evidence hold; a review is left.", "The records hold has been lifted, so only a review is left.", "The label of the hold button.", "The hold was released; a review is left.", "The hold expired yesterday; a review is left.", "Alex released the hold, only a review is left.", "Alex to review the hold list.", "The hold queue fix.", "Not the hold: an API key.", "An API key. The hold does not cover this card.", "Alex to hold the meeting."]) assert.equal(holdWait({ next_step: "Ship it.", blocker }), null, blocker)
  const long = waits(`${"The build is out and its notes are written. ".repeat(4)}Once the records hold is lifted, ${"clear the old builds and ".repeat(12)}stop.`)
  assert.match(long, /^\.\.\..*Once the records hold is lifted, .*\.\.\.$/u)
  assert.ok(long.length <= 166, String(long.length))
})

test("a heading that waits for a hold lists its card, whatever the next step is about", async () => {
  const root = await mkTempRoot("desk-hold-heading-")
  const card = (slug, body) => {
    mkdirSync(path.join(root, "site", slug), { recursive: true })
    writeFileSync(path.join(root, "site", slug, "task.md"), `---\ntitle: T\nstatus: processing\nupdated: "2026-11-10T00:00:00Z"\n---\n**Next step:** Ship it.\n\n${body}\n`)
  }
  card("undo-list", "## When the records hold lifts\n\n- Clear the old builds.")
  card("not-a-wait", "## What each entry holds\n\n## Once the hold was over\n\n```\n## When the hold lifts\n```")
  const tasks = await activeTasks(root)
  assert.deepEqual(tasks.waiting_for_hold.cards, [{ card: "site/undo-list", waits: 'Section "When the records hold lifts"' }])
  const boot = formatBootText({ status: "ready", active_tasks: tasks, push_accounts: [] })
  assert.match(boot, /\n- site\/undo-list: "Section "When the records hold lifts""/u)
  assert.doesNotMatch(boot, /more, listed as these are dealt with/u)
})

test("a rule or an open resource row that waits for a hold lists its card, and what is past or finished doesn't", async () => {
  const root = await mkTempRoot("desk-hold-rule-")
  const card = (slug, body) => {
    mkdirSync(path.join(root, "site", slug), { recursive: true })
    writeFileSync(path.join(root, "site", slug, "task.md"), `---\ntitle: T\nstatus: processing\nupdated: "2026-11-10T00:00:00Z"\n---\n**Next step:** Ship it.\n\n${body}\n`)
  }
  const row = (intended, terminal) => `## Resources\n\n| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |\n|---|---|---|---|---|---|\n| branch:marlow/site#old | task site/a | — | ${intended} | — | ${terminal} |`
  card("rule-applies", "- The records hold applies: delete nothing.")
  card("rule-means", "Limits: one worktree; the records hold means nothing is deleted here.")
  card("row-open", row("kept while the records hold is on", ""))
  card("row-retained", row("remove once merged", "retained-with-trigger: Stays for the records hold; Marlow removes it when the hold is lifted."))
  card("row-gone", row("remove once the records hold is lifted", "removed-and-absent: gone on 12 November"))
  card("dated", "- 2026-11-08: Records hold since this morning, delete nothing.")
  card("logged", "## Progress log\n\n- Delete nothing while the records hold is on.")
  card("logged-by-day", "## Progress log\n\n### 12 November\n\nDelete nothing while the records hold is on.")
  card("dated-and-continued", "- 2026-11-08: Paused the clean-up.\n\n  Delete nothing while the records hold is on.")
  card("rule-after-log", "## Progress log\n\n- 2026-11-08: Started.\n\n## Limits\n\n- Evidence hold: delete nothing.")
  card("waiting-section", "## Waiting on\n\nThe hold to be lifted.")
  card("rule-under", "- Under the hold, remove nothing.")
  const table = (cells, heading = "Limits") => `## ${heading}\n\n| What | Why |\n|---|---|\n| ${cells} |`
  card("table", table("Delete nothing | The hold applies"))
  card("table-done", table("Clear the old builds once the hold is lifted | done"))
  card("table-done-bold", table("Clear the old builds once the hold is lifted | **done**"))
  card("table-done-mark", table("Clear the old builds once the hold is lifted | ✅"))
  card("table-done-on", table("Clear the old builds once the hold is lifted | Done on 14 November"))
  card("table-done-link", table("Clear the old builds once the hold is lifted | done — PR #12"))
  card("table-removed-nothing", table("Removed: nothing yet | Waits until the hold lifts"))
  card("table-since", table("Finished worktrees stay | The hold applies | 2026-11-08"))
  card("table-dated", table("2026-11-08 | The hold applies"))
  card("table-over", table("Delete nothing | The hold no longer applies"))
  card("table-in-log", table("Delete nothing | The hold applies", "Progress log"))
  card("row-handed-over", row("kept while the hold is on", "handed over to harbor-two"))
  card("row-handed-over-bold", row("kept while the hold is on", "**Handed over** to harbor-two"))
  card("row-part-waits", row("kept while the hold is on", "removed locally; the remote branch stays until the hold lifts"))
  card("row-removed", row("kept while the hold is on", "removed after the hold lifted"))
  card("row-planned", row("kept while the hold is on", "removed once the hold lifts"))
  card("in-general", "Continue other work when a real hold is named.\n\nAlex put the trip on hold on Monday.")
  const { tracks } = await activeTasks(root)
  const cards = tracks.flatMap(({ tasks }) => tasks.map((task) => ({ card: `site/${task.slug}`, waits: holdWait(task) }))).filter(({ waits: quote }) => quote !== null)
  assert.deepEqual(cards.map(({ card: name }) => name).sort(), ["site/row-open", "site/row-part-waits", "site/row-planned", "site/row-retained", "site/rule-after-log", "site/rule-applies", "site/rule-means", "site/rule-under", "site/table", "site/table-removed-nothing", "site/table-since", "site/waiting-section"])
  assert.equal(cards.find(({ card: name }) => name === "site/table").waits, "Delete nothing; The hold applies")
  assert.equal(cards.find(({ card: name }) => name === "site/rule-applies").waits, "The records hold applies: delete nothing.")
})

test("a rule is found in its common forms, and one that says the hold is over, is ticked or is struck out isn't", () => {
  for (const line of [
    "Evidence hold: delete nothing on the build machine.",
    "The evidence hold in `~/.config/rules.md` applies: delete nothing.",
    "The **hold** applies: delete nothing.",
    "[ ] Clear the old builds once the hold is lifted.",
  ]) assert.ok(bodyWaitsForHold(line), line)
  for (const line of [
    "The records hold no longer applies: clean up as usual.",
    "The records hold ended, which means old worktrees can go.",
    "The evidence hold never applies to branches.",
    "Nothing is held. Alex ended it on 14 November. Any older line that waits for the hold is void.",
    "[x] Clear the old builds once the hold is lifted.",
    "~~The hold applies: delete nothing.~~",
  ]) assert.ok(!bodyWaitsForHold(line), line)
})

test("no waiting card adds nothing", () => assert.deepEqual(holdWaits([{ track: "site", tasks: [{ slug: "a", next_step: "Ship it.", blocker: null }] }]), {}))

test("boot and desk_status list every waiting card, longest-waiting first, and count those past ten", async () => {
  const root = await mkTempRoot("desk-hold-waits-")
  const card = (rel, day, next) => {
    mkdirSync(path.join(root, rel), { recursive: true })
    writeFileSync(path.join(root, rel, "task.md"), `---\ntitle: T\nstatus: processing\nupdated: "2026-11-${day}T00:00:00Z"\n---\n**Next step:** ${next}\n`)
  }
  card("desks/alex/site/clear-old-builds", "01", "Once the hold is lifted, clear the old builds.")
  for (let day = 11; day <= 20; day += 1) card(`site/waits-${day}`, String(day), "On hold until Marlow says so.")
  card("site/ships", "21", "Ship it.")
  const tasks = await activeTasks(root)
  const { waiting_for_hold: waiting } = tasks
  assert.equal(waiting.count, 11)
  assert.equal(waiting.cards.length, 10)
  assert.deepEqual(waiting.cards[0], { card: "desks/alex/site/clear-old-builds", waits: "Once the hold is lifted, clear the old builds." })
  assert.equal(waiting.fix, HOLD_FIX)

  const boot = { status: "ready", active_tasks: tasks, push_accounts: [] }
  const text = formatBootText(boot)
  assert.ok(text.includes(`Cards waiting for a hold (11): ${HOLD_FIX}\n- desks/alex/site/clear-old-builds: "Once the hold is lifted, clear the old builds."\n`), text)
  assert.match(text, /\n- and 1 more, listed as these are dealt with/u)
  const named = formatBootText({ ...boot, task: { status: "resolved", task: { ...tasks.tracks.find((track) => track.track === "site").tasks[0], track: "site" } } })
  assert.match(named, /\nCards waiting for a hold: 11 \(desk_status lists them\)\n/u)
  assert.doesNotMatch(formatBootText({ ...boot, task_only: true }), /waiting for a hold/u)
  assert.doesNotMatch(formatBootText({ status: "ready", active_tasks: { ...tasks, waiting_for_hold: undefined } }), /waiting for a hold/u)

  const ready = { status: "ok", state: "ready", root: { path: root }, admission: { summary: "ok", blockers: [] } }
  assert.deepEqual(compactStatus({ ...ready, active_tasks: tasks }).waiting_for_hold, waiting)
  assert.ok(!("waiting_for_hold" in compactStatus({ ...ready, active_tasks: null })))
})

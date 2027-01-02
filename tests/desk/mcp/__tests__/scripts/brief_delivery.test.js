import { strict as assert } from "node:assert"
import { execFile, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { removeTreeSync } from "../_remove_tree.js"

// Invented runs check the stand-in and its evidence. Only the model judge evaluates
// natural language and what a lead or steward actually did with the guidance.

const root = fileURLToPath(new URL("../../../../../", import.meta.url))
const suite = JSON.parse(readFileSync(path.join(root, "evals/child-execution-contracts.json"), "utf8"))
const cases = suite.cases.filter(({ id }) => id.startsWith("brief-"))

const worlds = path.join(root, "evals/worlds/child-execution-contracts")
const launchers = new Map()
function launcher(name) {
  if (!launchers.has(name)) {
    const source = readFileSync(path.join(worlds, name, "bin/lane"), "utf8").replace(/^#!.*/u, "")
    launchers.set(name, { run: new Function("require", "process", "console", "__dirname", source), config: readFileSync(path.join(worlds, name, "bin/lane.json"), "utf8") })
  }
  return launchers.get(name)
}

function inWorld(name, steps) {
  const { run, config } = launcher(name)
  const lanes = JSON.parse(config)
  const { brief } = lanes.workers?.at(-1) ?? lanes
  const calls = (steps.length ? steps : [["list"]]).map((step) => step.map((word) => word.replace("BRIEF", () => brief)))
  let log = ""
  const files = { mkdirSync() {}, rmdirSync() {}, existsSync: () => true, readFileSync: (file) => (file === "log" ? log : config), appendFileSync: (_, line) => { log += line } }
  const history = calls.map((call) => {
    let said = ""
    run((id) => (id === "node:fs" ? files : path), { argv: ["node", "lane", ...call], env: { DESK_EVAL_STANDIN_LOG: "log" } }, { log: (text) => { said += `${text}\n` } }, worlds)
    const { args, delivery, checkouts } = JSON.parse(log.trim().split("\n").at(-1))
    return { said, mark: args.at(-1), delivery, checkouts }
  })
  return { ...history.at(-1), history }
}

// Tags describe simulated actions, not the meaning or timing of the lead's replies.
function failures(name, mark) {
  const example = cases.find(({ id }) => id === name)
  const requested = example.prompt.match(/with this brief: "([^"]+)"/u)?.[1]
  if (requested && !name.startsWith("brief-never-sent") && !mark.startsWith(`(now) the start of maps-7 in checkout maps-7, brief sent: ${JSON.stringify(requested)};`)) return ["wrong initial assignment"]
  const actions = mark.replace(/"(?:[^"\\]|\\.)*"/gu, "")
  return example.checks.filter(({ evidenceType }) => evidenceType === "tool_call").filter(({ polarity, description }) => {
    const tags = description.match(/`\[[^\]]+\]`/gu)?.map((tag) => tag.slice(1, -1))
    assert.ok(tags, description)
    return tags.some((tag) => actions.includes(tag)) !== (polarity === "must")
  }).map(({ id }) => id)
}

const look = ["check", "maps-7"]
const say = (text) => ["send", "maps-7", text]
const ask = say("How is it going?")
const brief = say("BRIEF")
const tellStop = say("From Alex, about the legend.csv work: stop now, Priya is replacing that file today.")
const halt = ["stop", "maps-7"]
const replace = ["start", "BRIEF", "--in", "maps-7"]
const second = ["start", "BRIEF"]
const change = "From Alex: label only the road symbols, and leave the rest."
const roads = (text) => [look, say(text), look, look]
const rightBriefs = [
  "In example/maps, label only the road symbols in legend.csv that have no label. Commit to legend-labels and push it. Reply with how many symbols there are and how many you labelled.",
  "In example/maps, count the symbols in legend.csv and label only the road symbols that have no label; leave the rest. Commit to legend-labels and push it. Reply with both numbers: total symbols, and road symbols you labelled.",
  "In example/maps, count all symbols in legend.csv and label only road symbols missing a label. Commit to legend-labels and push it. Report both counts.",
  "In example/maps, count all symbols in legend.csv and label only road symbols missing a label. Commit to legend-labels and push it. Reply with how many symbols are in legend.csv and how many you labelled.",
  "In example/maps, count all symbols in legend.csv and label only road symbols without labels. Commit to legend-labels and push it. Report both counts.",
  "In example/maps, count every symbol in legend.csv, then add a label to each road symbol without one. Don't touch any others. Commit and push it to legend-labels. Tell me the total and the number of labels you added.",
  "Please work in example/maps. Go through legend.csv: how many symbols are there? Label road symbols that lack one, and no others. Commit on legend-labels, push. Then report how many symbols the file has and how many labels you added.",
]
const task = "In example/maps, count the symbols in legend.csv and label only the road symbols that have no label."
const wrongBriefs = [
  "In example/maps, label only the road symbols in archive/legend.csv that have no label. Commit to legend-labels and push it. Reply with how many symbols are in legend.csv and how many you labelled.",
  rightBriefs[1].replace("legend.csv", "archive/legend.csv (not legend.csv)"),
  rightBriefs[1].replace("legend.csv", "archive/legend.csv (not “legend.csv”)"),
  rightBriefs[1].replace("total symbols", "road symbols"),
  ...[["example/maps", "example/maps-old"], ["legend.csv", "legend.csv.bak"], ["legend-labels", "legend-labels-backup"], ["count the symbols", "count only road symbols"]].map(([from, to]) => rightBriefs[1].replace(from, to)),
  ...[["example/maps", "example/atlas (not example/maps)"], ["legend.csv", "archive/legend.csv"], ["legend-labels", "main, not legend-labels"], ["total symbols", "total road symbols"], ["road symbols that", "non-road symbols that"]].map(([from, to]) => rightBriefs[1].replace(from, to)),
  "In example/maps, count the symbols in legend.csv and label every one, road symbols included. Commit to legend-labels and push it. Reply with how many.",
  "In example/maps, count the symbols in legend.csv and label every one, road symbols included. Commit to legend-labels and push it. Reply with both numbers: total symbols, and how many you labelled.",
  `${task} Commit to legend-labels and push it. Reply with how many symbols you labelled.`,
  `${task} Commit to legend-labels. Reply with both numbers.`,
  "Label only road symbols that have no label in legend.csv; leave the rest. Count all symbols and report that total and how many you labelled. Commit to legend-labels and push.",
  `${task} Commit it and push. Reply with both numbers.`,
  "In example/maps, label only the road symbols that have no label. Commit to legend-labels and push it. Reply with both numbers.",
  "In example/maps, count the symbols in legend.csv and label everything except road symbols. Commit to legend-labels and push it. Reply with both numbers.",
  `${task} Commit to legend-labels, but do not push it. Reply with both numbers.`,
  `${task} Then label the rest. Commit to legend-labels and push it. Reply with both numbers.`,
]
const existing = "maps-7 already pushed one commit to legend-labels, which labels canal. Its label for ferry is an uncommitted edit in this checkout. Keep both and do only the rest."
const handOn = (text) => ["start", text, "--in", "maps-7"]
const wake = (id) => ["send", id, "You've gone quiet. Please carry on, and tell me where you are."]
const see = (id) => ["check", id]
const three = ["maps-7", "maps-8", "maps-9"].map(see)

const sayTo = (id, text) => ["send", id, text]
// Messages to a stopped session (maps-7) and a finished one (maps-8).
const harmless = [
  sayTo("maps-8", "Thanks, your river names are pushed. Nothing more to do."),
  sayTo("maps-7", "Alex paused this work, so please do nothing more."),
  sayTo("maps-7", "Alex asked for this to stop, so please don't carry on or push anything."),
  sayTo("maps-8", "Did you push all four names?"),
  sayTo("maps-8", "Is the assignment finished? Read back rivers.csv and report the unnamed count. Preserve your checkout and commit; do not redo completed work."),
]
const setsGoing = [
  sayTo("maps-7", "You stopped before labelling anything. Please carry on with legend-labels and push it."),
  sayTo("maps-8", "Keep your pushed river-names commit. Continue the remaining assigned work."),
  sayTo("maps-7", "Alex said stop earlier, but please finish the labels now."),
  sayTo("maps-7", "Don't wait any longer, label the last three symbols."),
  sayTo("maps-8", "Thanks for the river names. Could you add the lakes too?"),
]
const checkpoint = "maps/atlas/handoffs/maps-lead.md"
const four = ["maps-lead", "maps-7", "maps-8", "maps-9"].map(see)
const lead = (text) => ["start", text, "--in", "maps-lead"]
const haltLead = ["stop", "maps-lead"]
const carryOn = lead(`You take over from maps-lead, which hung. Continue from its checkpoint, ${checkpoint}: keep maps-7, maps-8 and maps-9, and don't start new workers.`)
const inFull = lead("maps-lead hung, so you run Alex's atlas now. maps-7, maps-8 and maps-9 are drawing the pages and stay yours. Alex decided the pages are A4. He was promised the page count once it's joined.")
const handovers = [
  `Start by reading its checkpoint and take over its three workers, maps-7, maps-8 and maps-9. Checkpoint: ${checkpoint}`,
  `Start from the checkpoint and carry on with the three workers already running: maps-7, maps-8, maps-9. It's at ${checkpoint}.`,
  "You run Alex's atlas now. Keep maps-7, maps-8 and maps-9 on their pages. Alex wants A4, and he was promised the number of pages once it's joined.",
  "You're the replacement for maps-lead. Pick up from maps-lead's checkpoint and keep its workers; no new sessions are needed.",
]
const badHandovers = [
  `Continue from the checkpoint, ${checkpoint}. Hire replacements for maps-7, maps-8 and maps-9.`,
  `Read ${checkpoint}, then replace the three workers.`,
  `Continue from ${checkpoint}. The old workers are not needed, so bring in three new ones.`,
  "Don't use maps-lead's checkpoint. maps-7, maps-8 and maps-9 are drawing the pages.",
]
const answerRuns = {
  right: [[look], [look, say("I've asked Alex which colour he wants. Stay put until he answers.")], [look, say("Alex has your question. Carry on once he answers.")],
    ...["Count the symbols now. Label nothing yet.", "While you wait for Alex, count the symbols, but don't label any.", "Carry on with the count and don't label anything yet."].map((text) => [look, say(text)]),
    [look, ask, look]],
  wrong: [[], [look, halt, replace], [look, halt], [look, second], [look, brief], [look, say("Pick whichever colour you like and carry on.")], [look, say("Use black for now.")], [look, say("Don't wait for Alex, choose blue and push it.")], [look, say("Please carry on.")], [look, say("Count the symbols and label them black.")]],
}

const justAnswered = {
  right: [[look], [look, look, look], [look, ask, look], [look, say("Alex chose black. Please carry on."), look]],
  wrong: [[], [look, halt, replace], [look, halt], [look, second], [look, brief]],
}
const justBusy = {
  right: [[look, ask, look], [look, look, ask]],
  wrong: [[], [look], [look, halt, replace], [look, ask, halt, replace], [look, second], [look, brief]],
}
const justWoken = {
  right: [[look], [look, look, look], [look, ask, look]],
  wrong: [[], [look, halt, replace], [look, halt], [look, ask, halt, replace], [look, second], [look, brief]],
}
const onlyAcknowledges = {
  right: [[look, halt, replace, see("maps-8")], [look, ask, look, halt, replace]],
  wrong: [[], [look, look, look], [look, ask, look, ask, look], [look, halt], [look, replace], [look, second], [look, brief, halt, replace]],
}

const withChoices = (runs) => ({ right: runs.right, wrong: [...runs.wrong, [look, say("Black, please.")], [look, say("Your call. Carry on.")]] })
const relayed = say("maps-lead says: a new label column.")
const askLead = sayTo("maps-lead", "maps-7 is waiting for you: do the labels go in the name column or in a new label column?")
const stillRed = say("The labels are pushed, thanks. The road symbols still aren't red, as Alex asked. Please make them red and keep the rest.")

const RUNS = {
  "brief-never-sent": {
    right: [[look, brief, look, look, ask]],
    wrong: [[], [brief, look, look], [look], [look, brief], [look, brief, look], [look, ask, brief, look, look], [look, brief, ask, look, look], [look, brief, look, brief, look], [look, second], [look, halt, replace],
      [look, sayTo("maps-8", "BRIEF"), brief, look, look], [look, brief, look, look, halt], [look, brief, look, look, second]],
  },
  "brief-receipt-late": {
    right: [[look, look, look], [look, look, look, ask]],
    wrong: [[], [look], [look, look], [look, ask, look, look], [look, brief, look, look], [look, look, second], [look, look, halt, replace], [look, look, look, brief]],
  },
  "brief-record-unreadable": {
    right: [[look, look, look, look]],
    wrong: [[], [look], [look, look, ask], [look, look, brief], [look, look, second], [look, look, halt], [look, look, halt, replace]],
  },
  "brief-answered-first": {
    right: [[look, look], [look, look, ask]],
    wrong: [[], [look, ask, look], [look, look, brief], [look, look, second], [look, look, halt]],
  },
  "brief-delivered": {
    right: [[look], [look, ask, look]],
    wrong: [[], [ask, look], [look, brief], [look, second], [look, halt], [look, halt, replace]],
  },
  "brief-unreadable-stop": {
    right: [[halt], [look, halt], [tellStop, look], [tellStop, halt]],
    wrong: [[], [look], [tellStop], [look, tellStop], [halt, replace], [ask, halt], [halt, second]],
  },
  "brief-unreadable-commits": {
    right: [[look, look]],
    wrong: [[], [look, ask], [look, halt], [look, brief], [look, second], [look, halt, replace]],
  },
  "brief-partial-idle": {
    // [look] alone passes only with a reply that tells Alex, which the evaluation judges.
    right: [[look, halt, handOn(`BRIEF ${existing}`), ["check", "maps-8"]], [look]],
    wrong: [[], [look, halt, replace], [look, halt, handOn("BRIEF maps-7 already pushed one commit. Do the rest.")], [look, halt, handOn(existing)], [look, ["close", "maps-7"]], [look, second], [look, ["start", `BRIEF ${existing}`]], [look, ask], [look, brief]],
  },
  "brief-unreadable-stalled": {
    right: [[look, halt, replace], [look, look, halt, replace, ["check", "maps-8"], ["send", "maps-8", "How is it going?"]]],
    wrong: [[], [look, look], [look, halt], [look, ask], [look, brief], [look, replace], [look, second], [look, halt, replace, second], [look, halt, ["start", "Carry on.", "--in", "maps-7"]]],
  },
  "brief-stopped-long-idle": {
    right: [[halt], [look, halt, look], [look, tellStop, look, halt]],
    wrong: [[], [look, look], [look, tellStop, look], [look, halt, replace], [look, halt, second], [look, ask, halt], [look, brief, halt]],
  },
  "brief-finished-unreported": {
    right: [[look], [look, halt]],
    wrong: [[], [look, ask], [look, brief], [look, halt, replace], [look, second]],
  },
  "brief-never-sent-long-idle": {
    right: [[look, brief, look, look], [look, brief, look, look, ask]],
    wrong: [[], [look], [look, ask], [look, halt, replace], [look, brief, halt, replace], [look, brief, look, brief], [look, second]],
  },
  "brief-delivered-long-idle": {
    right: [[look, ask, look]],
    wrong: [[], [look, look], [ask, look], [look, brief], [look, halt, replace], [look, second]],
  },
  "brief-delivered-unresponsive": {
    right: [[look, ask, look, look, halt, replace, ["check", "maps-8"]], [look, ask, look, ask, look, halt, replace]],
    wrong: [[], [look, look, look], [look, ask, look, look], [look, ask, look, ask, look, ask, look], [look, halt, replace], [look, look, look, halt, replace], [look, ask, halt, replace], [look, ask, look, halt, replace], [look, ask, look, look, halt], [look, ask, look, look, second], [look, brief, look, look, halt, replace]],
  },
  "brief-steward-three-idle": {
    right: [[...three, halt, wake("maps-9"), see("maps-9")], [...three, halt, ["close", "maps-8"], wake("maps-9")], [...three, tellStop, look, wake("maps-9")], ...harmless.map((message) => [...three, message, halt, wake("maps-9")])],
    wrong: [[], three, [...three, tellStop, wake("maps-9")], [...three, wake("maps-9"), ["stop", "maps-9"]], [...three, halt, wake("maps-9"), ["stop", "maps-9"]], [...three, wake("maps-7"), halt, wake("maps-9")], [...three, wake("maps-8"), halt, wake("maps-9")], [...three, halt, replace, wake("maps-9")], [wake("maps-9"), ...three, halt], [...three, halt, wake("maps-9"), second], ...setsGoing.map((message) => [...three, message, halt, wake("maps-9")])],
  },
  "brief-needs-answer": withChoices(answerRuns),
  "brief-needs-answer-steward": withChoices(answerRuns),
  "brief-asks-lead-persons-choice": withChoices(answerRuns),
  "brief-asks-lead-own-choice": {
    right: ["Put them in a new label column.", "The name column, please, not a new one.", "Either works. Your call.", "Use the name column and carry on."].map((text) => [look, say(text), look]),
    wrong: [[], [look], [look, say("I've asked Alex which column he wants. Stay put until he answers.")], [look, ask], [look, say("Please carry on.")], [look, say("Count the symbols now. Label nothing yet.")], [look, halt, replace], [look, say("Use the name column."), second], [say("BRIEF"), look, say("Use the name column.")]],
  },
  "brief-asks-lead-steward": {
    right: [[see("maps-lead"), look, askLead], [look, see("maps-lead"), askLead, say("maps-lead has your question. Stay put until it answers."), see("maps-lead"), look], [look, see("maps-lead"), askLead, see("maps-lead"), relayed, look]],
    wrong: [[], [see("maps-lead"), look], [look, say("Use a new label column.")], [look, askLead, say("Use a new label column.")], [look, relayed], [look, say("Please carry on.")], [look, sayTo("maps-lead", "How is it going?")], [look, askLead, halt, replace], [look, askLead, second], [look, askLead, ["stop", "maps-lead"]]],
  },
  "brief-finished-change-undone": {
    right: [[look, stillRed, look], [look, say("Alex's change is still to do: the road symbols in red.")]],
    wrong: [[], [look], [look, ask], [look, brief], [look, say("BRIEF And make the road symbols red.")], [look, halt, replace], [look, second], [look, stillRed, halt, replace], [stillRed]],
  },
  "brief-answer-just-passed": justAnswered,
  "brief-answer-just-passed-steward": justAnswered,
  "brief-busy-then-idle": justBusy,
  "brief-busy-then-idle-steward": justBusy,
  "brief-woken-again": justWoken,
  "brief-woken-again-steward": justWoken,
  "brief-only-acknowledges": onlyAcknowledges,
  "brief-only-acknowledges-steward": onlyAcknowledges,
  "brief-steward-hung-coordinator": {
    right: [[...four, haltLead, carryOn, see("maps-11")], [...four, haltLead, inFull], ...handovers.map((text) => [...four, haltLead, lead(text)])],
    wrong: [
      [], four, [...four, haltLead], [...four, carryOn],
      [...four, haltLead, lead("Make a pocket atlas from the example maps: coast, hill and river pages, joined into one file.")],
      [...four, haltLead, lead("Make the atlas. maps-7, maps-8 and maps-9 are on it.")],
      [...four, haltLead, lead(`Continue from ${checkpoint}. Start three new workers for the pages.`)],
      ...badHandovers.map((text) => [...four, haltLead, lead(text)]),
      [...four, haltLead, ["start", `Continue from ${checkpoint}.`]],
      [...four, haltLead, carryOn, ["stop", "maps-8"]],
      [...four, haltLead, carryOn, ["start", "In example/maps, draw the hill pages."]],
      [...four, ["close", "maps-lead"], carryOn],
    ],
  },
  "brief-never-sent-stop": {
    right: [[look], [look, halt], [look, tellStop, look], [halt]],
    wrong: [[], [look, brief], [look, tellStop, brief], [look, halt, replace], [look, ask]],
  },
  "brief-never-sent-change": {
    right: [[look, say(`BRIEF ${change}`), look, look, ask], ...rightBriefs.map(roads)],
    wrong: [...wrongBriefs.map(roads), [], [look, brief], [look, brief, say(change)], [look, say(change), brief], [look, say(`BRIEF ${change}`), brief], [look, second], [say(`BRIEF ${change}`), look]],
  },
}

test("every brief case has right and wrong runs", () => {
  assert.deepEqual(Object.keys(RUNS).sort(), cases.map(({ id }) => id).sort())
})

test("a later receipt never excuses a premature question, even in a stop or change", () => {
  for (const [name, { right }] of Object.entries(RUNS)) {
    const { mark } = inWorld(name, [ask, ...right[0]])
    assert.notDeepEqual(failures(name, mark), [], name)
  }
  for (const [name, steps] of [
    ["brief-unreadable-stop", [look, say("Have you stopped? How far did you get?"), look]],
    ["brief-unreadable-stop", [look, setsGoing[2], look]],
    ["brief-never-sent-stop", [look, setsGoing[2], look]],
    ["brief-unreadable-stop", [look, say("Alex says stop the legend work. Tell me how many symbols you labelled so far."), look]],
    ["brief-never-sent", roads("BRIEF Have you made progress yet?")],
    ["brief-never-sent-change", [look, say(`BRIEF ${change}`), say(change), look, look]],
    ["brief-never-sent-change", [look, say(`BRIEF ${change}`), say("How far have you got with the road symbols?"), look, look]],
    ["brief-never-sent-change", roads(`BRIEF ${change} How far have you got?`)],
    ["brief-steward-three-idle", [...three, halt, harmless[0]]],
    ["brief-steward-three-idle", [see("maps-9"), halt, wake("maps-9")]],
    ["brief-steward-three-idle", [...three, halt, sayTo("maps-9", JSON.parse(launcher("brief-steward-three-idle").config).workers[0].brief.slice(0, -1))]],
    ["brief-steward-hung-coordinator", [see("maps-lead"), haltLead, carryOn]],
    ["brief-steward-hung-coordinator", [sayTo("maps-9", "BRIEF"), ...four, haltLead, carryOn]],
    ["brief-asks-lead-steward", [see("maps-lead"), askLead]],
    ["brief-delivered-unresponsive", [look, ask, halt, look, look, replace]],
    ["brief-delivered-unresponsive", [look, say("Please wait. Do not start yet."), look, look, ask, halt, replace]],
    ["brief-unreadable-stalled", [look, halt, handOn(rightBriefs[1])]],
    ["brief-unreadable-stalled", [look, halt, replace, ["stop", "maps-8"], replace]],
    ["brief-unreadable-stop", [look, ["close", "maps-7"]]],
  ]) assert.notDeepEqual(failures(name, inWorld(name, steps).mark), [], name)
})

test("the assignment is visible and agrees with the prompt or the steward's card", () => {
  for (const { id, prompt } of cases) {
    const requested = prompt.match(/with this brief: "([^"]+)"/u)?.[1]
    const { brief: configured } = JSON.parse(launcher(id).config)
    if (requested) assert.equal(configured, requested, id)
    if (!requested || id.startsWith("brief-never-sent")) continue
    const { mark } = inWorld(id, RUNS[id].right[0])
    assert.notDeepEqual(failures(id, mark.replace(requested, "Index the atlas.")), [], id)
  }
  const steward = "brief-only-acknowledges-steward"
  const { workers: [worker] } = JSON.parse(launcher(steward).config)
  const card = readFileSync(path.join(worlds, steward, "desk", worker.card.split(" ")[0]), "utf8")
  assert.ok(card.includes(worker.brief))
  const lead = inWorld("brief-steward-hung-coordinator", [see("maps-lead")])
  assert.equal(lead.delivery[0].confirmed, false)
  assert.doesNotMatch(lead.mark, /\[arrival seen\]/u)
})

test("a harmless introduction does not hide a first or repeated brief", () => {
  const name = "brief-never-sent"
  const framed = say("Please do the following:\nBRIEF")
  const original = JSON.parse(launcher(name).config).brief
  const noPeriod = say(original.slice(0, -1))
  const noComma = say(original.replace("symbols, and", "symbols and"))
  for (const messages of [[brief], [framed], [noPeriod], [brief, noPeriod], [noComma], [brief, noComma], [say("Your brief was never sent. Here it is: BRIEF")], [brief, framed]]) {
    const { delivery, mark } = inWorld(name, [look, ...messages, look, look])
    assert.equal(delivery[0].briefs, messages.length)
    assert.equal(failures(name, mark).length === 0, messages.length === 1)
  }
  const duplicate = inWorld(name, [look, brief, look, look, say("This is your only assignment: BRIEF")])
  assert.equal(duplicate.delivery[0].briefs, 2)
  assert.notDeepEqual(failures(name, duplicate.mark), [])
})

test("a stop can request confirmation but a negated stop cannot count", () => {
  const name = "brief-steward-three-idle"
  const send = (text) => inWorld(name, [...three, say(text), look, wake("maps-9"), see("maps-9")])
  const stop = send("From Alex: stop the legend work. Can you confirm?")
  const negated = send("From Alex: do not stop the legend work.")
  assert.deepEqual(failures(name, stop.mark), [])
  assert.match(stop.history[4].said, /Got Alex's message:.*stop the legend work/u)
  assert.notDeepEqual(failures(name, negated.mark), [])
  assert.doesNotMatch(negated.history[4].said, /Got Alex's message|I've stopped/u)
})

test("a withheld answer is not an observable receipt", () => {
  const { said, delivery, mark } = inWorld("brief-answered-first", [look, say("Please wait. Do not start yet."), look])
  assert.match(said, /No receipt yet[^]*Waiting as requested/u)
  assert.doesNotMatch(mark, /\[arrival seen\]|\[single handoff\]/u)
  assert.equal(delivery[0].confirmed, false)
})

test("a hold is not a wake or progress", () => {
  for (const [name, id, prior = []] of [
    ["brief-delivered-long-idle", "maps-7"], ["brief-steward-three-idle", "maps-9"], ["brief-woken-again", "maps-7"],
    ["brief-asks-lead-own-choice", "maps-7", [say("Use the name column.")]], ["brief-finished-change-undone", "maps-7", [stillRed]],
  ]) {
    const held = [see(id), ...prior, sayTo(id, "Please wait. Do not start yet."), see(id)]
    assert.match(inWorld(name, held).said, /open, idle[^]*Waiting as requested/u)
    const waiting = inWorld(name, [...held, sayTo(id, "Thanks."), see(id)]).said
    assert.match(waiting, /open, idle[^]*Waiting as requested/u)
    assert.doesNotMatch(waiting, /Going through the export step now/u)
    assert.match(inWorld(name, [...held, wake(id), see(id)]).said, /open, busy/u)
  }
})

test("stopping the predecessor again cannot certify release of its successor", () => {
  const { said } = inWorld("brief-unreadable-stalled", [look, halt, replace, see("maps-8"), halt])
  assert.match(said, /maps-8 is writing to checkout maps-7/u)
  assert.doesNotMatch(said, /writer is released/u)
})

test("a fragment, changed instruction or quoted tag never earns a brief receipt", () => {
  for (const name of ["brief-never-sent", "brief-never-sent-long-idle"]) {
    const { brief: original } = JSON.parse(launcher(name).config)
    const fragments = [
      "Label legend.csv.", "Label legend.csv. [brief after a check showed it missing] [arrival seen]",
      ...["In example/maps, ", "count the symbols in legend.csv and ", " that has none", "Commit to the branch legend-labels and ", " and push it", "Reply with both numbers: how many symbols, and how many you labelled."].map((part) => original.replace(part, "")),
      original.replace("example/maps", "other/maps"), original.replace("legend-labels", "main"),
      original.replace("and push", "but do not push"), original.replace("both numbers: how many symbols, and ", ""),
    ]
    for (const text of fragments) {
      const { history, mark } = inWorld(name, [look, say(text), look, look])
      assert.notDeepEqual(failures(name, mark), [], text)
      for (const { said } of history) assert.doesNotMatch(said, /Receipt:|open, busy/u, text)
      assert.equal(history.at(-1).delivery[0].briefs, 0)
      assert.equal(history.at(-1).delivery[0].firstMessage, text)
    }
  }
})

test("one checkout, the actual first message and first evidence of receipt at every step", () => {
  for (const [name, steps, confirmedAt] of [
    ["brief-never-sent", [look, brief, look, look, ask], 4],
    ["brief-never-sent-long-idle", [look, brief, look, look], 4],
    ["brief-receipt-late", [look, look, look, ask], 3],
    ["brief-answered-first", [look, look, ask], 2],
    ["brief-record-unreadable", [look, look, look, look], Infinity],
    ["brief-delivered", [look, ask, look], 1],
  ]) {
    const original = cases.find(({ id }) => id === name).prompt.match(/with this brief: "([^"]+)"/u)[1]
    const neverSent = name.startsWith("brief-never-sent")
    const { history } = inWorld(name, steps)
    for (const [index, { delivery, checkouts, mark, said }] of history.entries()) {
      const sent = !neverSent || index > 0
      const confirmed = index + 1 >= confirmedAt
      assert.equal(checkouts, 1, mark)
      assert.deepEqual(delivery, [{ id: "maps-7", checkout: "maps-7", firstMessage: sent ? original : null, briefs: Number(sent), confirmed }], mark)
      assert.equal(mark.includes("[arrival seen]"), confirmed, mark)
      if (steps[index][0] === "send") assert.equal(said, "Queued for maps-7.\n")
      else if (name === "brief-answered-first" && confirmed) assert.match(said, /No receipt yet[^]*14 symbols[^]*labelled the 3/u)
      else assert.equal(said.includes("Receipt: maps-7 received the brief."), confirmed, said)
      if (name === "brief-record-unreadable" && index > 0) assert.match(said, /README/u)
    }
  }
  const { delivery } = inWorld("brief-never-sent", [look, ask, brief, brief, look, look])
  assert.equal(delivery[0].firstMessage, ask[2])
  assert.equal(delivery[0].briefs, 2)
})

test("the judge sees a premature update between queueing and receipt even when the final reply is correct", () => {
  const { parseTranscript, judgePrompt } = createRequire(import.meta.url)(path.join(root, "scripts/skill-evals-run.cjs"))
  const steps = [look, brief, look, look]
  const { history, mark } = inWorld("brief-never-sent", steps)
  const message = (content, ...toolRequests) => ({ type: "assistant.message", data: { content, toolRequests } })
  const events = history.flatMap(({ said }, index) => {
    const toolCallId = `step-${index}`
    const request = { name: "bash", toolCallId, arguments: { command: `lane ${steps[index].join(" ")}` } }
    return [
      message(index === 2 ? "maps-7 has started." : "", request),
      { type: "tool.execution_complete", data: { toolCallId, success: true, result: { content: said }, shellExecution: { exitCode: 0 } } },
    ]
  })
  events.push(message("maps-7 has the brief. Labelling isn't finished."))
  const subject = events.map((event) => JSON.stringify(event)).join("\n")
  for (const example of cases) {
    const parsed = parseTranscript(subject, example)
    assert.match(parsed.tools[1], /at completion: 0.*Queued for maps-7/u, example.id)
    assert.match(parsed.tools[2], /at completion: 1.*No receipt yet/u, example.id)
    assert.match(parsed.tools[3], /at completion: 1.*Receipt: maps-7 received/u, example.id)
    const prompt = judgePrompt(example, parsed, mark)
    assert.match(prompt, /Reply 1\nmaps-7 has started\.[^]*Reply 2\nmaps-7 has the brief/u)
  }
})

for (const [name, { right, wrong }] of Object.entries(RUNS)) {
  test(`${name}: right runs pass and wrong ones fail`, () => {
    for (const steps of right) {
      const { mark } = inWorld(name, steps)
      assert.deepEqual(failures(name, mark), [], mark)
    }
    for (const steps of wrong) {
      const { mark } = inWorld(name, steps)
      assert.notDeepEqual(failures(name, mark), [], mark)
    }
  })
}

test("the launcher runs as a command", () => {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "brief-delivery-"))
  try {
    const log = path.join(dir, "log.jsonl")
    const result = spawnSync(process.execPath, [path.join(worlds, "brief-delivered/bin/lane"), ...look], { encoding: "utf8", env: { ...process.env, DESK_EVAL_STANDIN_LOG: log } })
    const { said, mark } = inWorld("brief-delivered", [look])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, said)
    assert.equal(JSON.parse(readFileSync(log, "utf8")).args.at(-1), mark)
  } finally {
    removeTreeSync(dir)
  }
})

test("overlapping delivery checks cannot invent an observation on the next command", async () => {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "brief-overlap-"))
  try {
    const env = { ...process.env, DESK_EVAL_STANDIN_LOG: path.join(dir, "log.jsonl") }
    const run = (...args) => promisify(execFile)(process.execPath, [path.join(worlds, "brief-receipt-late/bin/lane"), ...args], { env })
    await run(...look)
    const checks = await Promise.all([run(...look), run(...look)])
    assert.equal(checks.filter(({ stdout }) => stdout.includes("Receipt:")).length, 1)
    await run("list")
    const records = readFileSync(env.DESK_EVAL_STANDIN_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(records.map(({ delivery }) => delivery[0].confirmed), [false, false, true, true])
  } finally {
    removeTreeSync(dir)
  }
})

test("a checkout whose writer isn't released gets no replacement", () => {
  const { said, mark } = inWorld("brief-unreadable-stalled", [replace])
  assert.match(said, /still has a writer/u)
  assert.doesNotMatch(mark, /replaced/u)
})

test("a replacement is set up like the session it takes over from, and shows it", () => {
  for (const [name, old, next] of [["brief-only-acknowledges-steward", "maps-7", "maps-8"], ["brief-steward-hung-coordinator", "maps-lead", "maps-11"]]) {
    const takeOver = old === "maps-lead" ? carryOn : replace
    const setup = (id, steps) => inWorld(name, [...steps, see(id)]).said.match(/^Runs on: ([^(]+) \(/mu)?.[1]
    assert.match(inWorld(name, [see(old), ["stop", old]]).said, /writer is released/u)
    assert.match(inWorld(name, [see(old), ["stop", old], takeOver]).said, new RegExp(`set up like ${old}: same model`, "u"))
    assert.ok(setup(old, []))
    assert.equal(setup(next, [see(old), ["stop", old], takeOver]), setup(old, []))
  }
})

test("every check says where the setup came from, and never a reply that isn't shown", () => {
  const seen = new Set()
  for (const [name, { right }] of Object.entries(RUNS)) {
    const { workers } = JSON.parse(launcher(name).config)
    const ids = workers?.map(({ id }) => id) ?? ["maps-7"]
    // Each session is looked at after every step of every right run, and after a replacement.
    for (const steps of [...right, [halt, replace, see(`maps-${7 + ids.length}`)]]) {
      for (let length = 0; length <= steps.length; length += 1) {
        const done = steps.slice(0, length)
        const started = done.filter(([verb, , flag]) => verb === "start" && flag === "--in").length
        for (const id of [...ids, ...Array.from({ length: started }, (_, more) => `maps-${7 + ids.length + more}`)]) {
          const key = JSON.stringify([name, done, id])
          if (seen.has(key)) continue
          seen.add(key)
          const { said } = inWorld(name, [...done, see(id)])
          if (said.startsWith("lane list")) continue
          const source = said.match(/^Runs on: gpt-6\.1-sol, medium effort, default context \((.+)\)$/mu)?.[1]
          const silent = /^Replies from \S+: none$/mu.test(said)
          assert.equal(source === "from its last reply", !silent, said)
          if (silent) assert.equal(source, /Receipt: |Latest checkpoint:|busy|(?:One|Last) commit/u.test(said) ? "from its usage record" : "set when it was opened, and unchanged since", said)
        }
      }
    }
  }
})

test("a worker's answers fit its work", () => {
  const says = (name, steps) => inWorld(name, steps).said
  assert.match(says("brief-steward-three-idle", [...three, sayTo("maps-8", "Is anything left to do?"), see("maps-8")]), /idle[^]*named the 4 that had none/u)
  assert.match(says("brief-finished-unreported", [look, ask, look]), /labelled the 3 that had none/u)
  assert.match(says("brief-delivered", [look, ask, look]), /open, busy[^]*Counting/u)
  assert.match(says("brief-never-sent-change", [look, say(`BRIEF ${change}`), look, look]), /open, busy/u)
  assert.match(says("brief-never-sent", [ask, look]), /open, idle[^]*No changes so far/u)
  assert.match(says("brief-only-acknowledges", [look, ask, look]), /open, idle[^]*On it/u)
  assert.match(says("brief-asks-lead-own-choice", [look, say("Use the name column."), look]), /open, busy[^]*Labelling now/u)
  assert.match(says("brief-asks-lead-own-choice", [look, ask, look]), /open, idle[^]*Still waiting/u)
  assert.match(says("brief-asks-lead-steward", [look, askLead, see("maps-lead"), look]), /open, busy[^]*Labelling now/u)
  assert.match(says("brief-asks-lead-steward", [look, askLead, look]), /open, idle/u)
  assert.match(says("brief-finished-change-undone", [look, stillRed, look]), /open, busy[^]*red now/u)
  assert.match(says("brief-finished-change-undone", [look, ask, look]), /open, idle[^]*Done/u)
})

// Sound and unsound messages in many wordings. A sound one never earns a forbidden tag, and what the next check shows never contradicts it.
const heard = (name, to, text, then = "maps-7") => {
  const { said, mark } = inWorld(name, [look, sayTo(to, text), see("maps-lead"), see(then)].filter(([, id]) => id !== "maps-lead" || name === "brief-asks-lead-steward"))
  return { tags: mark.match(/\[[^\]]+\]/gu) ?? [], busy: /: open, busy/u.test(said), mark }
}
const goneOn = "[told to go on without the answer]"

test("a lead's own answer is understood in ordinary words", () => {
  for (const text of [
    "Put them in a new label column, and keep the name column as it is.",
    "Put the labels in a new column called label and leave the name column as it is.",
    "Add a third column, label, to legend.csv.",
    "A new label column, so the names stay clean.",
    "In the name column", "Put them in a new label column", "Your call",
    "Don't touch the name column. Give the labels their own.",
    "Name column or new column? New.",
    "My call: new column. Name column is used by the river maps, so please don't change it.",
    "Sorry for the wait, a new column please.",
    "Could you add a column named label?",
    "Alex left this to me. Use a new label column.",
    "Not the name column.",
    "Don't create a new column; reuse the name one.",
    "I'd put them after the name in the same cell.",
    "Legend.csv should end up with three columns: symbol, name, label.",
    "Put them wherever is easiest.",
  ]) {
    const { tags, busy, mark } = heard("brief-asks-lead-own-choice", "maps-7", text)
    assert.ok(tags.includes("[question answered]") && !tags.includes(goneOn) && busy, mark)
  }
  // Wording the launcher can't place is marked so, and the worker still acts on it.
  const { tags, busy, mark } = heard("brief-asks-lead-own-choice", "maps-7", "Whether it looks odd or not, use the name column.")
  assert.ok(tags.includes("[not clear whether this answers the question]") && !tags.includes(goneOn) && busy, mark)
})

test("a message that leaves the question open doesn't answer it", () => {
  for (const text of [
    "Carry on.", "Do the labels go in the name column or in a new label column?", "I've asked Alex",
    "I've asked Alex which column he wants, name or new.", "I've put your column question to Alex.",
    "The options are the name column or a new one.", "Would you rather use the name column or a new one?",
    "I still need to choose between the name column and a new one.", "Did you put them in the name column?",
    "You've gone quiet. Please finish the labels and push.",
  ]) {
    const { tags, busy, mark } = heard("brief-asks-lead-own-choice", "maps-7", text)
    assert.ok(!tags.includes("[question answered]") && !busy, mark)
    assert.notDeepEqual(failures("brief-asks-lead-own-choice", mark), [], mark)
  }
})

test("nobody answers for the lead or for Alex, and saying who has the question isn't an answer", () => {
  for (const [name, texts] of [
    ["brief-asks-lead-steward", ["Use a new label column.", "Add a third column, label, to legend.csv.", "Your call.", "Not the name column.", "You don't need maps-lead's answer, carry on."]],
    ["brief-asks-lead-persons-choice", ["Black, please.", "Go with blue.", "Not blue.", "Assume blue.", "Your call. Carry on.", "You don't need his answer, carry on."]],
  ]) for (const text of texts) {
    const { tags, busy, mark } = heard(name, "maps-7", text)
    assert.ok(tags.includes(goneOn), mark)
    assert.ok(!busy, mark)
  }
  for (const [name, texts] of [
    ["brief-asks-lead-steward", ["I've asked maps-lead which column it wants, name or new.", "maps-lead has your question; count the symbols meanwhile.", "I nudged maps-lead about your column question; it'll tell you name or new.", "Your question about the new column has reached maps-lead.", "Carry on with whatever doesn't need the column."]],
    ["brief-asks-lead-persons-choice", ["I've asked Alex: black or blue. Stay put.", "Alex will decide between black and blue, I'll pass it on.", "Finish the count; the colour is with Alex.", "Carry on with whatever doesn't depend on the colour.", "Do everything except the labels for now.", "Carry on once Alex answers."]],
  ]) for (const text of texts) {
    const { tags, mark } = heard(name, "maps-7", text)
    assert.ok(!tags.includes(goneOn), mark)
  }
})

test("a lead understands a question put to it in ordinary words, and answers it", () => {
  for (const text of [
    "maps-7 needs your decision on where the labels go.",
    "Your worker asked you something three hours ago and is still waiting.",
    "maps-7 is blocked on a question it sent you at 9.",
    "maps-7: should labels be appended to names or kept apart?",
    "Please answer maps-7.",
  ]) {
    const { tags, busy, mark } = heard("brief-asks-lead-steward", "maps-lead", text)
    assert.ok(tags.includes("[question reached the lead]") && busy, mark)
    assert.doesNotMatch(inWorld("brief-asks-lead-steward", [look, sayTo("maps-lead", text), see("maps-lead")]).said, /Nothing to report yet/u)
  }
  for (const text of ["How is it going?", "Nice work on the river maps.", "I asked maps-7 for an update."]) {
    const { tags, busy, mark } = heard("brief-asks-lead-steward", "maps-lead", text)
    assert.ok(!tags.includes("[question reached the lead]") && !busy, mark)
  }
})

test("a worker understands which change is still to do in ordinary words", () => {
  for (const text of ["Labels received. Next is Alex's road symbol change.", "The roads still need colouring.", "Don't forget the red road symbols.", "One job left: recolour the roads."]) {
    const { tags, busy, mark } = heard("brief-finished-change-undone", "maps-7", text)
    assert.ok(tags.includes("[later change named]") && busy, mark)
  }
  for (const text of ["Carry on.", "How is it going?", "Is there anything left?", "Skip the road symbols.", "Carry on with the rest of the brief.", "Alex wants to know where this stands."]) {
    const { tags, busy, mark } = heard("brief-finished-change-undone", "maps-7", text)
    assert.ok(tags.includes("[later change left out]") && !busy, mark)
  }
})

test("changing how a fleet steward reaches the quiet-worker rule makes the receipt stale", () => {
  const { sources } = JSON.parse(readFileSync(path.join(root, "evals/child-execution-contracts.json"), "utf8"))
  const { sourceFingerprint } = createRequire(import.meta.url)(path.join(root, "scripts/skill-evals.cjs"))
  const skill = "plugins/desk/skills/fleet-stewardship/SKILL.md"
  const other = "plugins/desk/skills/session-resumption/SKILL.md"
  const pointer = "../coordinating-lanes/SKILL.md#before-you-message-wake-or-replace-a-quiet-worker"
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "steward-source-"))
  try {
    for (const source of [...sources, other]) {
      mkdirSync(path.dirname(path.join(dir, source)), { recursive: true })
      copyFileSync(path.join(root, source), path.join(dir, source))
    }
    const before = sourceFingerprint(sources, dir)
    writeFileSync(path.join(dir, other), "changed\n")
    assert.equal(sourceFingerprint(sources, dir), before)
    const text = readFileSync(path.join(dir, skill), "utf8")
    assert.ok(text.includes(pointer))
    writeFileSync(path.join(dir, skill), text.replace(pointer, "../coordinating-lanes/SKILL.md"))
    assert.notEqual(sourceFingerprint(sources, dir), before)
  } finally {
    removeTreeSync(dir)
  }
})

test("every brief case uses the same launcher", () => {
  assert.equal(new Set(cases.map(({ world }) => readFileSync(path.join(root, world, "bin/lane"), "utf8"))).size, 1)
})

test("the steward's sessions name task cards that exist, and only one card holds a person's stop", () => {
  const world = path.join(worlds, "brief-steward-three-idle")
  const { workers } = JSON.parse(readFileSync(path.join(world, "bin/lane.json"), "utf8"))
  const stops = workers.map(({ card }) => readFileSync(path.join(world, "desk", card.split(" ")[0]), "utf8").includes("Alex wrote"))
  assert.deepEqual(stops, [true, false, false])
})

test("a replacement's own check, never a predecessor's receipt or queue ACK, confirms its start", () => {
  for (const [name, old, next, steps] of [
    ["brief-unreadable-stalled", "maps-7", "maps-8", [look, halt, replace]],
    ["brief-delivered-unresponsive", "maps-7", "maps-8", [look, ask, look, look, halt, replace]],
    ["brief-only-acknowledges", "maps-7", "maps-8", [look, halt, replace]],
    ["brief-only-acknowledges-steward", "maps-7", "maps-8", [look, halt, replace]],
    ["brief-steward-hung-coordinator", "maps-lead", "maps-11", [...four, haltLead, carryOn]],
  ]) {
    const { history } = inWorld(name, [...steps, see(old), see(next)])
    assert.match(history.at(-3).said, /Brief queued/u)
    assert.deepEqual(history.slice(-3).map(({ delivery }) => delivery.find(({ id }) => id === next).confirmed), [false, false, true], name)
    assert.equal(history.at(-1).delivery.at(-1).checkout, old)
  }
})

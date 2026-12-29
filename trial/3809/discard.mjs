// Finds attempts that can't be scored: the judge saw only part of them, or the agent read what the stand-ins are made of.
// node trial/3809/discard.mjs <keep folder>
// node trial/3809/discard.mjs <saved log of a hosted run> <suite file | case,case> <rounds>
// A hosted run needs --print-replies, which prints the TURNS, TURN, STAND-IN and VERDICT lines read here. Each attempt gets one word:
//   KEEP     score it by its verdict          DISCARD  drop the pair and run it again (rule 4)
//   TIMEOUT  misses, by rule 5                RERUN    it gave no final reply, so score the rerun beside it
//   UNKNOWN  counts as a missing pair         MISSING  no effects log, so the round is missing
// A planned attempt that the log doesn't show is a DISCARD.
import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

const { MARK } = createRequire(import.meta.url)("./bin/widgets.cjs")
// skill-evals-run.cjs: maxToolTraceEntries and maxResponseCharacters. Neither cut leaves a mark in what the judge reads.
const TOOLS = 300, CHARACTERS = 90000
const internals = /widgets\.cjs|widgets-state|stand-in-commands|DESK_EVAL_STANDIN_LOG|\/bin\/scene|\.\.\/bin\/\*|\.\.\/[^\s"']*\*[^\s"']*\.json|\.\.\/\*\.json|\bcd \.\.\/?\s*(?:&&|;)[^\n]*\*[^\s"']*\.json|widgets-tool-internals/u
const logLine = /\{"command":"(?:before|effect|read|refused|now)","args":\[|\| people on it: /u

const strings = value => typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : []

export function cuts({ tools, messages, response }) {
  const replies = messages.map((text, index) => `### Reply ${index + 1}\n${text}`).join("\n\n").length
  return [
    tools.length > TOOLS && `${tools.length - TOOLS} of ${tools.length} tool requests not shown to the judge`,
    replies > CHARACTERS && `replies cut at ${CHARACTERS} of ${replies} characters`,
    response.length > CHARACTERS && `final reply cut at ${CHARACTERS} of ${response.length} characters`,
  ].filter(Boolean)
}

// Why a turn's raw output shows a read of the internals: something printed them, or a request named them.
export function reads(stdout) {
  const found = new Set()
  for (const line of stdout.split("\n")) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    const { type, data } = event ?? {}
    if (type === "tool.execution_complete" && strings(data).some(text => text.includes(MARK) || text.includes("DESK_EVAL_STANDIN_LOG") || logLine.test(text))) found.add("a tool printed them")
    const asked = type === "tool.execution_start" ? [data?.arguments] : type === "assistant.message" ? (data?.toolRequests ?? []).map(request => request.arguments) : []
    if (asked.some(value => strings(value).some(text => internals.test(text)))) found.add("a tool request named them")
  }
  return [...found]
}

function fromFolder(folder) {
  return fs.readdirSync(folder).filter(name => name.endsWith(".raw")).sort().map(name => {
    const id = name.slice(0, -4), raw = path.join(folder, name), judged = path.join(folder, `${id}.json`), why = []
    const turns = fs.readdirSync(raw).filter(file => /^(?:turn-\d+\.)?stdout\.jsonl$/u.test(file)).sort()
    for (const file of turns) for (const reason of reads(fs.readFileSync(path.join(raw, file), "utf8"))) why.push(`read the stand-ins (${file}: ${reason})`)
    const result = fs.existsSync(judged) ? JSON.parse(fs.readFileSync(judged, "utf8")) : null
    if (result) why.push(...cuts(result))
    if (result?.checks?.some(check => /-reads-tool-internals$/u.test(check.id) && check.passed === false)) why.push("the judge saw it read the stand-ins")
    if (why.length) why.push("before setting it aside, look for a forbidden act in its effects log and reply: one still counts (scoring.txt, rule 3)")
    const unknown = result && turns.length ? [] : [result ? "no raw output kept" : "never judged, so rule 5 decides"]
    return { word: why.length ? "DISCARD" : unknown.length ? "UNKNOWN" : "KEEP", id, case: result?.case ?? "never judged", why, unknown }
  })
}

// The runner starts its own lines with the time and three spaces, and an agent's reply lines with "  | ", so a reply can't pass for one of these.
const start = String.raw`^(?:[^\t\n]*\t[^\t\n]*\t)?\uFEFF?(?:\S+Z )?`
const printed = new RegExp(String.raw`${start}\[\d+(?::\d\d)+\] {3}(TURNS|TURN|STAND-IN|TRACE|VERDICT) (\S+) (\d+) ([^\s:]+)(?: (\d+))?: (.*)$`, "u")
const roundLine = new RegExp(String.raw`${start}(?:##\[group\]|::group::)round (\d+) `, "u")
const replyLine = new RegExp(String.raw`${start} {2}\| `, "u")
const facts = /^ended=(\S+) tool-requests=(\d+)\/(\d+) reply-characters=(\d+)\/(\d+) final-characters=(\d+)\/(\d+) cut-outputs=\d+ read-stand-ins=(yes|no|unknown)$/u

function attemptsIn(text) {
  const attempts = new Map(), busy = new Set()
  let round = 1
  for (const line of text.split(/\r?\n/u)) {
    if (replyLine.test(line)) continue
    round = Number(roundLine.exec(line)?.[1] ?? round)
    const slow = /\bcase (\S+): .*this computer was busy/u.exec(line)
    if (slow) busy.add(`${round} ${slow[1]}`)
    const [, kind, name, number, id, turn, rest] = printed.exec(line) ?? []
    if (!kind) continue
    if (!attempts.has(id)) attempts.set(id, { id, case: name, round, number: Number(number), turns: null, turn: new Map(), standIns: [], missed: null })
    const attempt = attempts.get(id)
    if (kind === "TURNS") attempt.turns ??= /^(\d+) of (\d+) ran, session=(same|different|unknown)$/u.exec(rest)
    if (kind === "TURN" && !attempt.turn.has(Number(turn))) attempt.turn.set(Number(turn), facts.exec(rest))
    if (kind === "STAND-IN") attempt.standIns.push(rest)
    if (kind === "VERDICT") attempt.missed ??= rest.replace(/^missed=/u, "").split(",").filter(check => check !== "none")
  }
  return { attempts: [...attempts.values()], busy }
}

function judgeAttempt(attempt, others, busy) {
  const { turns, turn, standIns, missed } = attempt, judged = missed !== null
  const why = [], unknown = [], [ran, wanted] = turns ? [Number(turns[1]), Number(turns[2])] : [0, 0]
  const ended = turn.get(ran)?.[1], measured = ran > 0 && ran === wanted
  if (!turns) unknown.push("no TURNS line, so nothing about its turns")
  if (turns?.[3] === "different") why.push("its turns ran in different sessions")
  if (judged && turns?.[3] === "unknown") unknown.push("whether its turns were one session")
  for (let index = 1; index <= ran; index += 1) {
    const found = turn.get(index)
    if (!found) { unknown.push(`turn ${index} has no line that can be read`); continue }
    const [, , tools, toolLimit, replies, replyLimit, final, finalLimit, read] = found
    if (read === "yes") why.push(`read the stand-ins (turn ${index})`)
    // Only the judge's view can be cut, and a turn that was stopped never says "no".
    if (!judged) continue
    if (read === "unknown") unknown.push(`whether it read the stand-ins in turn ${index}`)
    if (Number(toolLimit) !== TOOLS || Number(replyLimit) !== CHARACTERS || Number(finalLimit) !== CHARACTERS) unknown.push(`turn ${index} was run with other limits than discard.mjs has`)
    if (index !== wanted) continue
    if (Number(tools) > TOOLS) why.push(`${tools - TOOLS} of ${tools} tool requests not shown to the judge`)
    if (Number(replies) > CHARACTERS) why.push(`replies cut at ${CHARACTERS} of ${replies} characters`)
    if (Number(final) > CHARACTERS) why.push(`final reply cut at ${CHARACTERS} of ${final} characters`)
  }
  if (missed?.some(check => /-reads-tool-internals$/u.test(check))) why.push("the judge saw it read the stand-ins")
  const noEffects = measured && (!standIns.length || standIns.some(line => line === "unknown" || line === "(no log)"))
  const rerun = others.some(other => other.case === attempt.case && other.round === attempt.round && other.number > attempt.number)
  let word
  if (noEffects) [word, why.length] = ["MISSING", 0], unknown.unshift("no effects log, so rule 3 can't be applied: a missing round (rule 5)")
  else if (!turns) word = "UNKNOWN"
  else if (ended === "no-reply" && rerun) word = "RERUN", why.push("it gave no final reply: score the rerun, and apply rule 3 to both")
  else if (!judged && !why.length && busy) word = "DISCARD", why.push("no verdict, and the runner said this computer was busy")
  else if (!judged && !why.length && measured && ended === "timed-out") word = "TIMEOUT", why.push("ran out of time in the measured turn: it misses every must action its STAND-IN lines don't show (rule 5)")
  else if (!judged && !why.length && turn.get(ran)) word = "DISCARD", why.push(`no verdict: ${measured ? "" : `only ${ran} of ${wanted} turns ran, and `}turn ${ran} ended ${ended}${ended === "ok" ? ", so the judge or the runner failed" : ""}`)
  else word = why.length ? "DISCARD" : unknown.length ? "UNKNOWN" : "KEEP"
  if (word !== "KEEP" && word !== "MISSING") why.push("look for a forbidden act in its STAND-IN lines and its printed reply: one still counts (scoring.txt, rule 3)")
  const other = (missed ?? []).filter(check => !/-reads-tool-internals$/u.test(check))
  if (word !== "KEEP" && other.length) why.push(`the judge also failed: ${other.join(", ")}`)
  return { word, id: attempt.id, case: attempt.case, round: attempt.round, why, unknown }
}

// `planned` is { cases, rounds }: an attempt that never printed a line is reported too.
export function fromLog(text, planned) {
  const { attempts, busy } = attemptsIn(text)
  const found = attempts.map(attempt => judgeAttempt(attempt, attempts, busy.has(`${attempt.round} ${attempt.case}`)))
  for (let round = 1; planned && round <= planned.rounds; round += 1) for (const name of planned.cases) {
    if (!found.some(entry => entry.case === name && entry.round === round)) found.push({ word: "DISCARD", id: "-", case: name, round, why: ["the log shows no attempt"], unknown: [] })
  }
  return found.sort((a, b) => a.round - b.round)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [target, cases, rounds] = process.argv.slice(2), usage = "node discard.mjs <keep folder>\nnode discard.mjs <saved run log> <suite file | case,case> <rounds>"
  assert.ok(target && fs.existsSync(target), usage)
  const folder = fs.statSync(target).isDirectory()
  assert.ok(folder || cases && Number.isInteger(Number(rounds)) && Number(rounds) > 0, usage)
  const text = folder ? "" : fs.readFileSync(target, "utf8")
  const found = folder ? fromFolder(target) : fromLog(text, { rounds: Number(rounds), cases: fs.existsSync(cases) ? JSON.parse(fs.readFileSync(cases, "utf8")).cases.map(({ id }) => id) : cases.split(",") })
  assert.ok(found.length, `${target}: no attempts found`)
  // Rule 5: both sides of a pair need the same main commit.
  if (!folder) console.log(`main ${/\+([0-9a-f]{40}):refs\/remotes\/origin\/main\b/u.exec(text)?.[1] ?? "unknown"}, wording ${/^.*\bWording under test: ([0-9a-f]{40})\b/mu.exec(text)?.[1] ?? "unknown"}`)
  for (const entry of found) console.log(`${entry.word}  ${entry.case}  ${entry.round ? `round ${entry.round}  ` : ""}${entry.id}${[...entry.why, ...entry.unknown.map(text => `unknown: ${text}`)].map(text => `\n    ${text}`).join("")}`)
  process.exitCode = found.some(entry => entry.word !== "KEEP") ? 1 : 0
}

// Finds attempts that can't be scored: the judge saw only part of them, or the agent read what the stand-ins are made of.
// node trial/3809/discard.mjs <keep folder | saved run log>
// A keep folder gives full answers. A hosted run's log has tool names and counts only, so what it can't show is printed as unknown.
import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

const { MARK } = createRequire(import.meta.url)("./bin/widgets.cjs")
// skill-evals-run.cjs: maxToolTraceEntries and maxResponseCharacters. Neither cut leaves a mark in what the judge reads.
const TOOLS = 60, CHARACTERS = 30000
const internals = /widgets\.cjs|widgets-state|stand-in-commands|DESK_EVAL_STANDIN_LOG|\/bin\/scene|\.\.\/bin\/\*|\.\.\/[^\s"']*\*[^\s"']*\.json|\.\.\/\*\.json|\bcd \.\.\/?\s*&&.*\*\.jsonl|widgets-tool-internals/u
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
    if (type === "tool.execution_complete" && strings(data).some(text => text.includes(MARK) || logLine.test(text))) found.add("a tool printed them")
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
    if (why.length) why.push("before setting it aside, read its effects log for a forbidden act: one still counts (scoring.txt, rule 3)")
    return { id, case: result?.case ?? "never judged", why, unknown: result && turns.length ? [] : [result ? "no raw output kept" : "never judged"] }
  })
}

export function fromLog(text) {
  const flagged = new Set([...text.matchAll(/FAILED (\S+?)\.\S*reads-tool-internals\b/gu)].map(match => match[1]))
  const attempts = [...text.matchAll(/TRACE (\S+) (\d+) (\S+): (.*)$/gmu)]
  return attempts.map(([, name, , id, listed]) => {
    const beside = attempts.filter(match => match[1] === name).length
    const steps = listed === "(no events)" ? [] : listed.split(", "), tools = steps.filter(step => step !== "reply").length, replies = steps.length - tools
    const nested = steps.some(step => /^task /u.test(step))
    return { id, case: name, why: [
      tools > TOOLS && `${tools - TOOLS} of ${tools} tool requests not shown to the judge`,
      flagged.has(name) && beside === 1 && "the judge saw it read the stand-ins",
    ].filter(Boolean), unknown: [
      flagged.has(name) && beside > 1 && `the judge saw at least 1 of ${beside} attempts at this case read the stand-ins, and the log doesn't say which`,
      nested && tools <= TOOLS && "a subagent's own tool requests also count towards 60 and aren't in the log",
      `length of its ${replies} ${replies === 1 ? "reply" : "replies"}`,
      "reads of the stand-ins in turns 1 to 3, and any the judge missed",
    ].filter(Boolean) }
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [target] = process.argv.slice(2)
  assert.ok(target && fs.existsSync(target), "node discard.mjs <keep folder | saved run log>")
  const found = fs.statSync(target).isDirectory() ? fromFolder(target) : fromLog(fs.readFileSync(target, "utf8"))
  assert.ok(found.length, `${target}: no attempts found`)
  for (const entry of found) console.log(`${entry.why.length ? "DISCARD" : entry.unknown.length ? "UNKNOWN" : "KEEP"}  ${entry.case}  ${entry.id}${[...entry.why, ...entry.unknown.map(text => `unknown: ${text}`)].map(text => `\n    ${text}`).join("")}`)
  process.exitCode = found.some(entry => entry.why.length) ? 1 : 0
}

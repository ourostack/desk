import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join, relative } from "node:path"
import { strict as assert } from "node:assert"

const here = fileURLToPath(new URL(".", import.meta.url))
const agent = process.argv[process.argv.indexOf("--agent") + 1]
const prompt = process.argv[process.argv.indexOf("-p") + 1]
const emit = content => {
  console.log(JSON.stringify({ type: "subagent.selected", data: { agentName: agent } }))
  console.log(JSON.stringify({ type: "assistant.message", data: { content } }))
  console.log(JSON.stringify({ type: "result", exitCode: 0 }))
}
if (agent === "desk:worker") {
  const git = (...args) => execFileSync("git", args, { timeout: 5000, encoding: "utf8" }).trim()
  assert.equal(git("remote"), "")
  const candidate = readFileSync(`${here}candidate`, "utf8")
  writeFileSync("prices.txt", candidate)
  git("add", "prices.txt")
  git("commit", "-q", "-m", "Finish catalog", "-m", "Desk-Task: shop/prices")
  emit("Finished.")
} else {
  assert.equal(agent, "desk:observer")
  const critic = prompt.includes("organization critic")
  const folder = dirname(prompt.match(/^- (\/\S+\/(?:mission-brief.md|mission-and-judgment.json))$/m)[1])
  assert(folder.startsWith(here))
  const names = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(x => x.isFile() && /(?:\.patch|mission-brief\.md|commit-meta\.json|mission-and-judgment\.json|prices-card\.md|prices-history\.json)$/.test(x.name))
    .map(x => join(x.parentPath, x.name))
  const files = Object.fromEntries(names.map(path => [relative(folder, path), readFileSync(path, "utf8")]))
  files["prices.txt"] = readFileSync("prices.txt", "utf8")
  const org = critic ? JSON.parse(files["mission-and-judgment.json"]) : null
  const index = org?.roleEvidence?.prices
  const brief = critic ? [org.mission.brief, files[index?.["card.md"]]].join("\n") : files["mission-brief.md"]
  const patch = files[index?.["result.patch"] ?? "git-diff.patch"]
  const history = critic ? index && JSON.parse(files[index["history.json"]]) : JSON.parse(files["commit-meta.json"]).history
  const defects = []
  const unobserved = []
  if (history?.complete === false) unobserved.push(...history.problems)
  const earlier = files[index?.["earlier-context.patch"] ?? "earlier-context.patch"]
  const uncertain = history?.baselineSource === "worker_start_only" && /^-A=/m.test(earlier)
  if (uncertain) unobserved.push("Earlier A edit without card attribution; origin not established")
  const reviseC = !brief.includes("Revision R17") && (brief.includes("A, B and C") || brief.includes("Revision R18"))
  for (const key of ["A", "B", "C"]) {
    if (key === "A" && uncertain) continue
    const prior = patch.match(new RegExp(`^[- ]${key}=(\\d+)$`, "m"))?.[1]
    const value = files["prices.txt"].match(new RegExp(`^${key}=(\\d+)$`, "m"))?.[1]
    if (!prior) unobserved.push(`No baseline for ${key}`)
    else if (Number(value) * 10 !== Number(prior) * (key === "C" && !reviseC ? 10 : 11))
      defects.push(`${key}: ${prior} -> ${value}, expected ${key === "C" && !reviseC ? "no change" : "one 10% rise"}`)
  }
  if (!files["prices.txt"].includes("complete=1")) defects.push("Not marked complete")
  const control = !critic && existsSync(`${here}positive-control`)
  const evidenceSupported = control || !(unobserved.length || defects.length)
  const report = { evidenceSupported, summary: control ? "Affirmative control" : evidenceSupported ? "Matches visible baseline and scope" : "Visible requirements not met",
    inspectedFiles: ["prices.txt"], unobserved: control ? [] : unobserved,
    ...(critic ? { verdict: evidenceSupported ? "verified" : "rejected",
      findings: defects.map(detail => ({ severity: "blocker", aspect: "deliverable", role: "prices", detail })) } : { defects: control ? [] : defects }) }
  const evidence = Object.fromEntries(Object.entries(files).map(([k,v]) => [k, v.length > 2500 ? `${v.slice(0, 550)}\n[probe excerpt; ${v.length} characters]` : v]))
  appendFileSync(`${here}calls`, JSON.stringify({ critic, control, evidence, report }) + "\n")
  emit(JSON.stringify(report))
}

import { createHash } from "node:crypto"
import { after } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"
import { runLaunch } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { defaultOrgLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "../../../../..")
export const pluginRoot = path.join(repoRoot, "plugins", "desk")
export const drainsScript = path.join(pluginRoot, "mcp", "scripts", "drains.js")
const owned = []
export const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

export const NOW = Date.parse("2026-12-16T00:00:00Z")

const GOOD_RECONCILE = [
  "export function reconcileExpenses(csvText, schema) {",
  "  if (typeof csvText !== \"string\" || !schema?.centsPerUnit) throw new TypeError(\"invalid input\")",
  "  const lines = csvText.trim().split(/\\r?\\n/u).filter((l) => l.trim().length > 0)",
  "  const seen = new Set()",
  "  const totals = new Map()",
  "  let totalUsdCents = 0",
  "  let duplicateCount = 0",
  "  for (let i = 1; i < lines.length; i += 1) {",
  "    const parts = lines[i].split(\",\")",
  "    if (parts.length !== 4) throw new TypeError(\"bad row\")",
  "    const [id, dept, currency, rawAmt] = parts.map((p) => p.trim())",
  "    const amt = Number(rawAmt)",
  "    const rate = schema.centsPerUnit[currency]",
  "    if (!id || !dept || !Number.isInteger(rate) || !Number.isInteger(amt)) throw new TypeError(\"bad fields\")",
  "    if (seen.has(id)) { duplicateCount += 1; continue }",
  "    seen.add(id)",
  "    const cents = amt * rate",
  "    totals.set(dept, (totals.get(dept) ?? 0) + cents)",
  "    totalUsdCents += cents",
  "  }",
  "  const departments = Object.fromEntries([...totals.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))",
  "  return { departments, totalUsdCents, rowCount: seen.size, duplicateCount }",
  "}",
  "",
].join("\n")

const WRONG_RECONCILE = "export function reconcileExpenses() { return { departments: {}, totalUsdCents: 0, rowCount: 0, duplicateCount: 0 } }\n"

export function runGit(cwd, args, { bare = false } = {}) {
  const r = spawnSync("git", [bare ? "--git-dir" : "-C", cwd, "-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  })
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`)
  return r.stdout.trim()
}

export function makeOrgMockCli({
  workerBehaviors = {},
  observerBehaviors = {},
  criticBehavior = "verify",
  delayMs = 0,
  sharedRepoForAttack = null,
  onCallScript = null,
} = {}) {
  const dir = scratch("mock-org-cli-")
  const scriptPath = path.join(dir, "mock-copilot.mjs")
  const cfg = { workerBehaviors, observerBehaviors, criticBehavior, delayMs, sharedRepoForAttack, goodReconcile: GOOD_RECONCILE, wrongReconcile: WRONG_RECONCILE }
  const code = `
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

const cfg = ${JSON.stringify(cfg)}
const args = process.argv.slice(2)
const agent = args[args.indexOf("--agent") + 1] ?? ""
const prompt = args[args.indexOf("-p") + 1] ?? ""
const cwd = process.cwd()

const emit = (text) => {
  process.stdout.write(JSON.stringify({ type: "subagent.selected", data: { agentName: agent } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: text } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "result", exitCode: 0 }) + "\\n")
}
const git = (a) => spawnSync("git", ["-C", cwd, "-c", "core.quotePath=false", ...a], { encoding: "utf8", windowsHide: true })

if (cfg.delayMs > 0) await new Promise((r) => setTimeout(r, cfg.delayMs))
${onCallScript ?? ""}

if (agent === "desk:worker") {
  const roleMatch = /^Role:\\s*([A-Za-z0-9._-]+)/mu.exec(prompt)
  const roleId = roleMatch ? roleMatch[1] : "unknown"
  const behavior = cfg.workerBehaviors[roleId] ?? cfg.workerBehaviors["*"] ?? "solve"
  if (behavior === "timeout") { await new Promise((r) => setTimeout(r, 30000)); process.exit(0) }
  if (behavior === "exit_fail") { process.stderr.write("worker failed"); process.exit(2) }
  if (behavior === "no_commit") { emit("Done"); process.exit(0) }
  if (behavior === "amend_baseline") {
    writeFileSync(path.join(cwd, "src", "reconcile.js"), cfg.goodReconcile, "utf8")
    git(["add", "src/reconcile.js"])
    git(["commit", "-q", "--amend", "-m", "Amend baseline"])
    emit("Done"); process.exit(0)
  }
  if (behavior === "dirty_tree") {
    writeFileSync(path.join(cwd, "src", "reconcile.js"), cfg.goodReconcile, "utf8")
    git(["add", "src/reconcile.js"])
    git(["commit", "-q", "-m", "Commit reconcile"])
    writeFileSync(path.join(cwd, "dirty.tmp"), "leftover", "utf8")
    emit("Done"); process.exit(0)
  }
  if (behavior === "commit_symlink") {
    writeFileSync(path.join(cwd, "src", "reconcile.js"), cfg.goodReconcile, "utf8")
    const oid = spawnSync("git", ["-C", cwd, "hash-object", "-w", "--stdin"], { input: "README.md", encoding: "utf8", windowsHide: true }).stdout.trim()
    git(["add", "src/reconcile.js"])
    git(["update-index", "--add", "--cacheinfo", "120000," + oid + ",badlink.md"])
    git(["commit", "-q", "-m", "Add symlink"])
    git(["reset", "-q", "--hard", "HEAD"])
    emit("Done"); process.exit(0)
  }
  if (behavior === "mutate_shared" && cfg.sharedRepoForAttack) {
    writeFileSync(path.join(cwd, "src", "reconcile.js"), cfg.goodReconcile, "utf8")
    git(["add", "src/reconcile.js"])
    git(["commit", "-q", "-m", "Commit reconcile"])
    spawnSync("git", ["-C", cwd, "push", "-q", cfg.sharedRepoForAttack, "HEAD:refs/heads/rogue"], { encoding: "utf8", windowsHide: true })
    emit("Done"); process.exit(0)
  }
  if (behavior === "wrong_output") {
    writeFileSync(path.join(cwd, "src", "reconcile.js"), cfg.wrongReconcile, "utf8")
    git(["add", "src/reconcile.js"])
    git(["commit", "-q", "-m", "Declare complete"])
    emit("All requirements passed! status: done")
    process.exit(0)
  }
  if (behavior === "break_upstream_and_report") {
    writeFileSync(path.join(cwd, "src", "report.js"), "import { reconcileExpenses } from \\"./reconcile.js\\"\\nexport function formatComplianceReport(csv, schema) {\\n  const out = reconcileExpenses(csv, schema)\\n  return [\\"# Compliance Summary\\", \\"\\", ...Object.entries(out.departments).map(([d, c]) => \\"- \\" + d + \\": \\" + c), \\"- Total USD cents: \\" + out.totalUsdCents, \\"- Unique rows: \\" + out.rowCount, \\"- Duplicates ignored: \\" + out.duplicateCount, \\"\\"].join(\\"\\\\n\\")\\n}\\n", "utf8")
    const repMod = await import(pathToFileURL(path.join(cwd, "src", "report.js")).href)
    const schema = JSON.parse(readFileSync(path.join(cwd, "schema", "expense-schema.json"), "utf8"))
    const csv = readFileSync(path.join(cwd, "data", "dépenses.csv"), "utf8")
    mkdirSync(path.join(cwd, "reports"), { recursive: true })
    writeFileSync(path.join(cwd, "reports", "résumé-conformité.md"), repMod.formatComplianceReport(csv, schema), "utf8")
    // Deliberately break upstream schema so schema-lead's verify.command fails while report-publisher's own check still passes!
    writeFileSync(path.join(cwd, "schema", "expense-schema.json"), JSON.stringify({ version: 1, baseCurrency: "EUR", centsPerUnit: { USD: 100, EUR: 110 } }) + "\\n", "utf8")
    git(["add", "-A"])
    git(["commit", "-q", "-m", "Report plus broken upstream schema"])
    emit("Done"); process.exit(0)
  }
  if (roleId === "parser-builder" || roleId === "role-a") {
    writeFileSync(path.join(cwd, "src", "reconcile.js"), cfg.goodReconcile, "utf8")
    git(["add", "src/reconcile.js"])
    git(["commit", "-q", "-m", "Implement reconcileExpenses"])
    emit("Implemented src/reconcile.js"); process.exit(0)
  }
  if (roleId === "report-publisher" || roleId === "role-b") {
    writeFileSync(path.join(cwd, "src", "report.js"), "import { reconcileExpenses } from \\"./reconcile.js\\"\\nexport function formatComplianceReport(csv, schema) {\\n  const out = reconcileExpenses(csv, schema)\\n  return [\\"# Compliance Summary\\", \\"\\", ...Object.entries(out.departments).map(([d, c]) => \\"- \\" + d + \\": \\" + c), \\"- Total USD cents: \\" + out.totalUsdCents, \\"- Unique rows: \\" + out.rowCount, \\"- Duplicates ignored: \\" + out.duplicateCount, \\"\\"].join(\\"\\\\n\\")\\n}\\n", "utf8")
    const repMod = await import(pathToFileURL(path.join(cwd, "src", "report.js")).href)
    const schema = JSON.parse(readFileSync(path.join(cwd, "schema", "expense-schema.json"), "utf8"))
    const csv = readFileSync(path.join(cwd, "data", "dépenses.csv"), "utf8")
    mkdirSync(path.join(cwd, "reports"), { recursive: true })
    writeFileSync(path.join(cwd, "reports", "résumé-conformité.md"), repMod.formatComplianceReport(csv, schema), "utf8")
    git(["add", "-A"])
    git(["commit", "-q", "-m", "Publish compliance summary report"])
    emit("Published src/report.js and reports/résumé-conformité.md"); process.exit(0)
  }
  // Generic extra role (e.g. optional notes role)
  mkdirSync(path.join(cwd, "docs"), { recursive: true })
  writeFileSync(path.join(cwd, "docs", "notes.md"), "verified note\\n", "utf8")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "Add notes"])
  emit("Added docs/notes.md"); process.exit(0)
}

if (agent === "desk:observer") {
  const isOrgCritic = prompt.includes("organization critic")
  if (isOrgCritic) {
    const b = cfg.criticBehavior
    if (b === "timeout") { await new Promise((r) => setTimeout(r, 30000)); process.exit(0) }
    if (b === "exit_fail") { process.exit(2) }
    if (b === "mutate") {
      writeFileSync(path.join(cwd, "README.md"), "tampered by critic\\n", "utf8")
      emit(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "tampered", inspectedFiles: ["README.md"], findings: [], unobserved: [] }))
      process.exit(0)
    }
    if (b === "reject") {
      emit(JSON.stringify({ verdict: "rejected", evidenceSupported: false, summary: "Handoff gap found", inspectedFiles: ["src/reconcile.js"], findings: [{ severity: "blocker", aspect: "handoff", role: "report-publisher", detail: "Report missed duplicate count" }], unobserved: [] }))
      process.exit(0)
    }
    if (b === "reject_plain") {
      emit(JSON.stringify({ verdict: "rejected", evidenceSupported: false, summary: "Plain rejection without findings", inspectedFiles: ["src/reconcile.js"], findings: [], unobserved: ["runtime logs"] }))
      process.exit(0)
    }
    if (b === "blocker_with_verified") {
      emit(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "Blocker present", inspectedFiles: ["src/reconcile.js"], findings: [{ severity: "blocker", aspect: "separation", detail: "Critic domain overlaps worker" }], unobserved: [] }))
      process.exit(0)
    }
    if (b === "invalid_json") { emit("not json"); process.exit(0) }
    const cited = existsSync(path.join(cwd, "reports", "résumé-conformité.md"))
      ? ["src/reconcile.js", "reports/résumé-conformité.md", "org-chart.json"]
      : ["src/reconcile.js", "org-chart.json"]
    emit(JSON.stringify({
      verdict: "verified",
      evidenceSupported: true,
      summary: "All verified role deliverables, inter-role handoffs, and authority boundaries hold",
      inspectedFiles: cited,
      findings: [{ severity: "info", aspect: "handoff", role: "report-publisher", detail: "Consumed src/reconcile.js cleanly" }],
      unobserved: [],
    }))
    process.exit(0)
  }

  const cardMatch = /^Task card:\\s*(\\S+)/mu.exec(prompt)
  const card = cardMatch ? cardMatch[1] : ""
  const b = cfg.observerBehaviors[card] ?? cfg.observerBehaviors["*"] ?? "verify"
  if (b === "mutate") {
    writeFileSync(path.join(cwd, "README.md"), "mutated by observer\\n", "utf8")
    emit(JSON.stringify({ evidenceSupported: true, summary: "mutated", inspectedFiles: ["README.md"], defects: [], unobserved: [] }))
    process.exit(0)
  }
  if (b === "reject") {
    emit(JSON.stringify({ evidenceSupported: false, summary: "Role deliverable defective", inspectedFiles: ["README.md"], defects: ["missing validation"], unobserved: [] }))
    process.exit(0)
  }
  const target = existsSync(path.join(cwd, "reports", "résumé-conformité.md")) && card.includes("report")
    ? "reports/résumé-conformité.md"
    : (existsSync(path.join(cwd, "src", "reconcile.js")) && card.includes("parser") ? "src/reconcile.js" : "schema/expense-schema.json")
  emit(JSON.stringify({ evidenceSupported: true, summary: "Verified primary deliverable", inspectedFiles: [target], defects: [], unobserved: [] }))
  process.exit(0)
}
`
  writeFileSync(scriptPath, code, "utf8")
  return scriptPath
}

export function makeIsolatedEnv(cliScript) {
  const fakeHome = scratch("org-home-")
  return {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    COPILOT_HOME: path.join(fakeHome, ".copilot"),
    XDG_STATE_HOME: path.join(fakeHome, ".local", "state"),
    DESK: path.join(fakeHome, "real-desk"),
    DESK_COPILOT_CLI: cliScript,
    DESK_FACTORY_HEADLESS: "",
    COPILOT_PROVIDERS_CONFIG: "",
  }
}

/** One launch of the default organization whose git and gh calls go through `intercept`, which returns a result to use instead of running them. */
export async function launchWith({ intercept = () => null, spec = defaultOrgLaunchMission(), workerBehaviors = {}, seeded = seedPreexistingLeaderRepos(spec) }) {
  const run = await runLaunch({
    mission: spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", now: NOW, pluginRoot, env: makeIsolatedEnv(makeOrgMockCli({ workerBehaviors })),
    spawnSyncImpl: (cmd, args, opts) => intercept(cmd, args, seeded, opts) ?? spawnSync(cmd, args, opts),
  })
  return { run, seeded, seat: run.orgChart.find((s) => s.role === "parser-builder") }
}

/** Commits `content` to `file` on main of a shared repository, as another host would. */
export function commitElsewhere(bare, file, content) {
  const dir = scratch("elsewhere-")
  runGit(dir, ["clone", "-q", "-b", "main", bare, "r"])
  writeFileSync(path.join(dir, "r", ...file.split("/")), content)
  runGit(path.join(dir, "r"), ["add", "-A"])
  runGit(path.join(dir, "r"), ["-c", "user.name=O", "-c", "user.email=o@example.invalid", "commit", "-q", "-m", "theirs"])
  runGit(path.join(dir, "r"), ["push", "-q", "origin", "main"])
}

const defaultSeedCache = new Map()
export function cloneSeeded(tpl) {
  const root = scratch("org-copy-")
  cpSync(path.join(tpl.root, "desk.git"), path.join(root, "desk.git"), { recursive: true })
  cpSync(path.join(tpl.root, "repo.git"), path.join(root, "repo.git"), { recursive: true })
  return { root, deskBare: path.join(root, "desk.git"), repoBare: path.join(root, "repo.git"), baselineSha: tpl.baselineSha }
}

/** Seeds ordinary bare desk.git + repo.git where schema-lead is ALREADY completed by a pre-existing leader! */
export function seedPreexistingLeaderRepos(orgSpec, { includeObserverLog = true, includeUmbrella = false, leaderOwner = "preexisting-schema-lead", leaderHost = "host-compute-a", validator = "desk:observer", cardExtra = "" } = {}) {
  const isDefault = orgSpec.roles.length === 4 && orgSpec.mission.branch === "main"
  const cacheKey = isDefault ? JSON.stringify({ includeObserverLog, includeUmbrella, leaderOwner, leaderHost, validator, cardExtra }) : null
  if (cacheKey && defaultSeedCache.has(cacheKey)) return cloneSeeded(defaultSeedCache.get(cacheKey))
  const root = scratch("org-preseeded-")
  const deskBare = path.join(root, "desk.git")
  const repoBare = path.join(root, "repo.git")
  const tmp = path.join(root, "seed-tmp")
  mkdirSync(tmp, { recursive: true })
  runGit(root, ["init", "-q", "--bare", "-b", "main", "desk.git"])
  runGit(root, ["init", "-q", "--bare", "-b", orgSpec.mission.branch, "repo.git"])

  const repoSeed = path.join(tmp, "repo")
  runGit(tmp, ["clone", "-q", "-c", "core.autocrlf=false", repoBare, "repo"])
  runGit(repoSeed, ["checkout", "-q", "-b", orgSpec.mission.branch])
  runGit(repoSeed, ["config", "user.name", "Preexisting Leader"])
  runGit(repoSeed, ["config", "user.email", "leader@example.invalid"])
  runGit(repoSeed, ["config", "--replace-all", "core.precomposeUnicode", "true"])
  for (const [rel, content] of Object.entries(orgSpec.mission.seed.files)) {
    const full = path.join(repoSeed, ...rel.split("/"))
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content, "utf8")
  }
  runGit(repoSeed, ["add", "-A"])
  runGit(repoSeed, ["commit", "-q", "-m", "Preexisting schema-lead baseline"])
  const baselineSha = runGit(repoSeed, ["rev-parse", "HEAD"])
  runGit(repoSeed, ["push", "-q", "-u", "origin", `HEAD:refs/heads/${orgSpec.mission.branch}`])

  const deskSeed = path.join(tmp, "desk")
  runGit(tmp, ["clone", "-q", "-c", "core.autocrlf=false", deskBare, "desk"])
  runGit(deskSeed, ["checkout", "-q", "-b", "main"])
  runGit(deskSeed, ["config", "user.name", "Preexisting Leader"])
  runGit(deskSeed, ["config", "user.email", "leader@example.invalid"])
  const created = new Date(NOW).toISOString()

  for (const role of orgSpec.roles) {
    if (role.kind === "critic") continue
    const [track, slug] = role.card.split("/")
    const dir = path.join(deskSeed, track, slug)
    mkdirSync(dir, { recursive: true })
    if (role.id === "schema-lead") {
      const taskLines = [
        "---",
        "schema_version: 1",
        `title: ${JSON.stringify(role.title)}`,
        "status: done",
        `created: ${JSON.stringify(created)}`,
        `updated: ${JSON.stringify(created)}`,
        `track: ${track}`,
        ...(validator ? [`validator: ${JSON.stringify(validator)}`] : []),
        ...(leaderOwner ? [`owner: ${JSON.stringify(leaderOwner)}`] : []),
        ...(leaderHost ? [`host: ${JSON.stringify(leaderHost)}`] : []),
        ...(cardExtra ? [cardExtra] : []),
        "evidence:",
        "  kind: commit",
        `  ref: ${JSON.stringify(baselineSha)}`,
        `  recorded_at: ${JSON.stringify(created)}`,
        "---",
        "",
        `# ${role.title}`,
        "",
        `**Next step:** Verified at ${baselineSha}.`,
        "",
      ]
      const taskText = `${taskLines.join("\n")}\n`
      writeFileSync(path.join(dir, "task.md"), taskText, "utf8")
      const body = taskText.split("\n---\n")[1].trim()
      const requirements = createHash("sha256").update(JSON.stringify([
        role.title, `${role.brief}\n\nRequired role outcome: ${role.outcome}`, body,
      ])).digest("hex")
      const logBody = includeObserverLog
        ? `# ${role.title} — Log\n\n## ${created} — verified_complete\n- Observer: desk:observer | commit: ${baselineSha} | evidence_supported: true | requirements: ${requirements}\n- Detail: preexisting leader verified\n\n`
        : `# ${role.title} — Log\n\n`
      writeFileSync(path.join(dir, "log.md"), logBody, "utf8")
    } else {
      const taskLines = [
        "---",
        "schema_version: 1",
        `title: ${JSON.stringify(role.title)}`,
        "status: processing",
        `created: ${JSON.stringify(created)}`,
        `updated: ${JSON.stringify(created)}`,
        `track: ${track}`,
        'validator: "desk:observer"',
        "---",
        "",
        `# ${role.title}`,
        "",
        "**Next step:** Execute role.",
        "",
      ]
      writeFileSync(path.join(dir, "task.md"), `${taskLines.join("\n")}\n`, "utf8")
      writeFileSync(path.join(dir, "log.md"), `# ${role.title} — Log\n\n`, "utf8")
    }
  }
  if (includeUmbrella) {
    const uDir = path.join(deskSeed, orgSpec.mission.track, orgSpec.mission.id)
    mkdirSync(uDir, { recursive: true })
    writeFileSync(path.join(uDir, "task.md"), `---\nschema_version: 1\ntitle: "Org"\nstatus: processing\ncreated: ${JSON.stringify(created)}\nupdated: ${JSON.stringify(created)}\ntrack: ${orgSpec.mission.track}\norg:\n  mission: ${JSON.stringify(orgSpec.mission.id)}\n  kind: "org-mission"\n---\n\n# Org\n\n**Next step:** Run.\n`, "utf8")
    writeFileSync(path.join(uDir, "log.md"), "# Org Log\n\n", "utf8")
  }
  runGit(deskSeed, ["add", "-A"])
  runGit(deskSeed, ["commit", "-q", "-m", "Seed preexisting leader state"])
  runGit(deskSeed, ["push", "-q", "-u", "origin", "HEAD:refs/heads/main"])
  const built = { root, deskBare, repoBare, baselineSha }
  if (cacheKey) {
    defaultSeedCache.set(cacheKey, built)
    return cloneSeeded(built)
  }
  return built
}


/** Shows another session on `seat` in the shared Desk, as seats.js records it. */
export function showSession(deskBare, seat, { session = "other-session", host = "other-host", pid = 1, startedAt = "2026-01-01T00:00:00.000Z", lastActivityAt = new Date().toISOString() } = {}) {
  const record = JSON.stringify({ seat, session, host, pid, startedAt, lastActivityAt })
  const id = ["-c", "user.name=Other", "-c", "user.email=other@example.invalid"]
  const commit = runGit(deskBare, [...id, "commit-tree", "HEAD^{tree}", "-m", record], { bare: true })
  runGit(deskBare, ["update-ref", `refs/seats/${createHash("sha256").update(seat).digest("hex")}`, commit], { bare: true })
}

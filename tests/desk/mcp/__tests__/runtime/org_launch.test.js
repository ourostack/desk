import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"
import { parseFrontmatterLite } from "../../../../../plugins/desk/mcp/src/desk/frontmatter-lite.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { defaultLaunchMission, runLaunch, validateLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { claimCard } from "../../../../../plugins/desk/mcp/src/runtime/leases.js"
import { defaultOrgLaunchMission, isOrgMissionSpec, parseOrgCriticReport, validateOrgLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "../../../../..")
const pluginRoot = path.join(repoRoot, "plugins", "desk")
const drainsScript = path.join(pluginRoot, "mcp", "scripts", "drains.js")
const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const NOW = Date.parse("2026-12-16T00:00:00Z")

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

function runGit(cwd, args, { bare = false } = {}) {
  const r = spawnSync("git", [bare ? "--git-dir" : "-C", cwd, "-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  })
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function makeOrgMockCli({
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

function makeIsolatedEnv(cliScript) {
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

const defaultSeedCache = new Map()
function cloneSeeded(tpl) {
  const root = scratch("org-copy-")
  cpSync(path.join(tpl.root, "desk.git"), path.join(root, "desk.git"), { recursive: true })
  cpSync(path.join(tpl.root, "repo.git"), path.join(root, "repo.git"), { recursive: true })
  return { root, deskBare: path.join(root, "desk.git"), repoBare: path.join(root, "repo.git"), baselineSha: tpl.baselineSha }
}

/** Seeds ordinary bare desk.git + repo.git where schema-lead is ALREADY completed by a pre-existing leader! */
function seedPreexistingLeaderRepos(orgSpec, { includeObserverLog = true, includeUmbrella = false, leaderOwner = "preexisting-schema-lead", leaderHost = "host-compute-a", validator = "desk:observer", cardExtra = "" } = {}) {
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
      writeFileSync(path.join(dir, "task.md"), `${taskLines.join("\n")}\n`, "utf8")
      const logBody = includeObserverLog
        ? `# ${role.title} — Log\n\n## ${created} — verified_complete\n- Observer: desk:observer | commit: ${baselineSha} | evidence_supported: true\n- Detail: preexisting leader verified\n\n`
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

test("happy path adopts preexisting verified leader, launches missing roles with inter-role handoff + blind org critic, and cold-resumes via CLI with zero workers/observers/lease mutations", async () => {
  const spec = defaultOrgLaunchMission()
  const seeded = seedPreexistingLeaderRepos(spec)
  const cli = makeOrgMockCli()
  const env = makeIsolatedEnv(cli)

  const res = await runLaunch({ mission: spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(res.ok, true)
  assert.equal(res.mode, "organization")
  assert.equal(res.action, "executed_verified")
  assert.equal(res.workersSpawned, 2)
  assert.equal(res.observersSpawned, 3)
  assert.equal(res.leasesMutated, 2)
  assert.deepEqual(res.missingSeats, [])
  assert.equal(res.progress.verifiedRequired, 3)
  assert.equal(res.progress.totalRequired, 3)

  const byRole = Object.fromEntries(res.orgChart.map((r) => [r.role, r]))
  assert.equal(byRole["schema-lead"].seatStatus, "adopted")
  assert.equal(byRole["schema-lead"].owner, "preexisting-schema-lead")
  assert.equal(byRole["schema-lead"].host, "host-compute-a")
  assert.equal(byRole["schema-lead"].verifiedCommit, seeded.baselineSha)
  assert.equal(byRole["parser-builder"].seatStatus, "launched")
  assert.equal(byRole["parser-builder"].host, "host-compute-a")
  assert.equal(byRole["report-publisher"].seatStatus, "launched")
  assert.equal(byRole["report-publisher"].host, "host-compute-b")
  assert.equal(byRole["org-critic"].seatStatus, "launched")
  assert.equal(byRole["org-critic"].host, "host-audit-c")
  assert.equal(byRole["org-critic"].failureDomain, "domain-c")
  assert.equal(res.critic.verified, true)
  assert.equal(res.critic.handsOff, true)
  assert.equal(res.critic.persistedRecord, true)
  assert.equal(res.handoffs.length, 2)
  assert.ok(res.handoffs.every((h) => h.status === "completed"))

  // Verify persisted ordinary Desk umbrella card & role card parse cleanly under frontmatter-lite (zero node_modules parity).
  const umbrellaRaw = runGit(seeded.deskBare, ["show", `main:${spec.mission.track}/${spec.mission.id}/task.md`], { bare: true })
  const umbrellaParsed = parseFrontmatterLite(umbrellaRaw, { strict: true })
  assert.equal(umbrellaParsed.data.status, "done")
  assert.equal(umbrellaParsed.data.org.kind, "org-mission")
  assert.equal(umbrellaParsed.data.org.org_fingerprint, res.critic.orgFingerprint)
  assert.match(umbrellaRaw, /\| parser-builder \| worker \| catalog\/parser-builder \| launched \|/u)

  const pubRaw = runGit(seeded.deskBare, ["show", "main:catalog/report-publisher/task.md"], { bare: true })
  const pubParsed = parseFrontmatterLite(pubRaw, { strict: true })
  assert.equal(pubParsed.data.status, "done")
  assert.deepEqual(pubParsed.data.org.authority, ["repo:synthetic/catalog", "role:publish"])
  assert.deepEqual(pubParsed.data.org.depends_on, ["parser-builder"])
  assert.equal(pubParsed.data.evidence.ref, res.target.headCommit)
  // Monotonic audit timestamps across sequential roles -> umbrella org critic (Defect #3 regression).
  const parserRaw = runGit(seeded.deskBare, ["show", "main:catalog/parser-builder/task.md"], { bare: true })
  const parserUpdated = Date.parse(parseFrontmatterLite(parserRaw, { strict: true }).data.updated)
  const pubUpdated = Date.parse(pubParsed.data.updated)
  const umbrellaUpdated = Date.parse(umbrellaParsed.data.updated)
  assert.ok(parserUpdated < pubUpdated && pubUpdated < umbrellaUpdated, "persisted timestamps must advance monotonically across role 1 -> role 2 -> org critic")

  // Cold resume through the real drains launch CLI from a separate directory pointing ONLY at --desk + --repo.
  const missionFile = path.join(scratch("org-cli-"), "org-mission.json")
  writeFileSync(missionFile, JSON.stringify(spec), "utf8")
  let out = ""
  let err = ""
  const exitCode = await runDrainsCli({
    argv: ["launch", "--mission", missionFile, "--desk", seeded.deskBare, "--repo", seeded.repoBare, "--host", "copilot"],
    script: drainsScript,
    env,
    io: { stdout: { write: (s) => { out += s } }, stderr: { write: (s) => { err += s } }, stdin: process.stdin },
    now: () => NOW + 10_000,
  })
  assert.equal(exitCode, 0, err)
  const resumed = JSON.parse(out)
  assert.equal(resumed.ok, true)
  assert.equal(resumed.action, "resumed_verified")
  assert.equal(resumed.workersSpawned, 0)
  assert.equal(resumed.observersSpawned, 0)
  assert.equal(resumed.leasesMutated, 0)
  assert.equal(resumed.critic.reusedRecord, true)
  const resumedByRole = Object.fromEntries(resumed.orgChart.map((r) => [r.role, r]))
  assert.equal(resumedByRole["schema-lead"].seatStatus, "adopted")
  assert.equal(resumedByRole["parser-builder"].seatStatus, "resumed_verified")
  assert.equal(resumedByRole["report-publisher"].seatStatus, "resumed_verified")
  assert.equal(resumedByRole["org-critic"].seatStatus, "resumed_verified")

  // Changing judgment invalidates orgFingerprint and automatically re-runs blind org critic (0 workers!).
  const changedJudgment = structuredClone(spec)
  changedJudgment.judgment.maxRolesPerHost = 3
  const recrit = await runLaunch({ mission: changedJudgment, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", now: NOW + 20_000, env, pluginRoot })
  assert.equal(recrit.ok, true)
  assert.equal(recrit.workersSpawned, 0)
  assert.equal(recrit.observersSpawned, 1)
  assert.equal(recrit.leasesMutated, 0)
  assert.equal(recrit.critic.reusedRecord, false)
  assert.notEqual(recrit.critic.orgFingerprint, res.critic.orgFingerprint)
})

test("incremental missing-seat handoff across runs, allowPartialProgress: false, optional missing seats, and every missing-seat reason", async () => {
  const run1Spec = defaultOrgLaunchMission()
  run1Spec.resources.find((r) => r.id === "host-compute-b").available = false
  const seeded = seedPreexistingLeaderRepos(run1Spec)
  const cli = makeOrgMockCli()
  const env = makeIsolatedEnv(cli)

  // Run 1: host-compute-b offline -> schema-lead adopted, parser-builder launched & verified, report-publisher exposed in missingSeats.
  const r1 = await runLaunch({ mission: run1Spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(r1.ok, false)
  assert.equal(r1.action, "partial_progress_missing_seats")
  assert.equal(r1.workersSpawned, 1)
  assert.equal(r1.observersSpawned, 1)
  assert.equal(r1.leasesMutated, 1)
  assert.equal(r1.missingSeats.length, 1)
  assert.equal(r1.missingSeats[0].role, "report-publisher")
  assert.match(r1.missingSeats[0].reason, /^missing_capabilities:/u)
  assert.equal(r1.critic.skipped, true)
  const umb1 = runGit(seeded.deskBare, ["show", `main:${run1Spec.mission.track}/${run1Spec.mission.id}/task.md`], { bare: true })
  assert.match(umb1, /report-publisher.*missing_capabilities/u)

  // Run 2: host-compute-b back online against the SAME --desk + --repo -> adopts schema-lead & resumes parser-builder (0 duplicate workers!), launches ONLY report-publisher + org-critic.
  const run2Spec = defaultOrgLaunchMission()
  const r2 = await runLaunch({ mission: run2Spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", now: NOW + 5000, env, pluginRoot })
  assert.equal(r2.ok, true)
  assert.equal(r2.action, "executed_verified")
  assert.equal(r2.workersSpawned, 1)
  assert.equal(r2.observersSpawned, 2)
  assert.equal(r2.leasesMutated, 1)
  assert.deepEqual(r2.missingSeats, [])
  assert.equal(r2.orgChart.find((s) => s.role === "parser-builder").seatStatus, "resumed_verified")
  assert.equal(r2.orgChart.find((s) => s.role === "report-publisher").seatStatus, "launched")

  // allowPartialProgress: false aborts before taking any lease or spawning any worker when a required executable or critic seat is missing.
  const strictSpec = defaultOrgLaunchMission()
  strictSpec.judgment.allowPartialProgress = false
  strictSpec.resources.find((r) => r.id === "host-compute-b").available = false
  strictSpec.resources.find((r) => r.id === "host-audit-c").available = false
  const strictWs = path.join(scratch("org-strict-"), "ws")
  const rStrict = await runLaunch({ mission: strictSpec, workspace: strictWs, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rStrict.ok, false)
  assert.equal(rStrict.action, "held_missing_required_seats")
  assert.equal(rStrict.workersSpawned, 0)
  assert.equal(rStrict.observersSpawned, 0)
  assert.equal(rStrict.leasesMutated, 0)
  assert.ok(rStrict.missingSeats.some((m) => m.role === "report-publisher"))
  assert.ok(rStrict.missingSeats.some((m) => m.role === "org-critic"))

  // allowPartialProgress: false also catches an already-held required seat without spawning any workers.
  const strictHeld = seedPreexistingLeaderRepos(defaultOrgLaunchMission(), { leaderOwner: null, leaderHost: null })
  const strictHeldSpec = defaultOrgLaunchMission()
  strictHeldSpec.judgment.allowPartialProgress = false
  const rStrictHeld = await runLaunch({ mission: strictHeldSpec, desk: strictHeld.deskBare, repo: strictHeld.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rStrictHeld.ok, false)
  assert.equal(rStrictHeld.action, "held_missing_required_seats")
  assert.equal(rStrictHeld.workersSpawned, 0)
  assert.match(rStrictHeld.status[0], /0 missing, 1 held/u)

  // Every remaining missing-seat reason: authority_outside_judgment_scope, no_available_resource, insufficient_host_authority, no_distinct_critic_failure_domain, host_capacity_exhausted.
  const scopeSpec = defaultOrgLaunchMission()
  scopeSpec.roles.find((r) => r.id === "parser-builder").requiredAuthority.push("env:prod")
  const seededScope = seedPreexistingLeaderRepos(scopeSpec)
  const rScope = await runLaunch({ mission: scopeSpec, desk: seededScope.deskBare, repo: seededScope.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rScope.ok, false)
  assert.match(rScope.missingSeats.find((m) => m.role === "parser-builder").reason, /^authority_outside_judgment_scope:env:prod$/u)
  assert.match(rScope.orgChart.find((s) => s.role === "report-publisher").holdReason, /^waiting_on_handoff:parser-builder$/u)

  const noneAvail = defaultOrgLaunchMission()
  for (const h of noneAvail.resources) h.available = false
  const seededNone = seedPreexistingLeaderRepos(noneAvail)
  const rNone = await runLaunch({ mission: noneAvail, desk: seededNone.deskBare, repo: seededNone.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rNone.ok, false)
  assert.equal(rNone.action, "partial_progress_missing_seats")
  assert.equal(rNone.missingSeats.find((m) => m.role === "parser-builder").reason, "no_available_resource")

  const noHostAuth = defaultOrgLaunchMission()
  noHostAuth.resources.find((r) => r.id === "host-compute-a").authority = ["repo:synthetic/catalog"]
  const seededAuth = seedPreexistingLeaderRepos(noHostAuth)
  const rAuth = await runLaunch({ mission: noHostAuth, desk: seededAuth.deskBare, repo: seededAuth.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rAuth.ok, false)
  assert.match(rAuth.missingSeats.find((m) => m.role === "parser-builder").reason, /^insufficient_host_authority:/u)

  const distinctCritic = defaultOrgLaunchMission()
  distinctCritic.resources.find((r) => r.id === "host-audit-c").failureDomain = "domain-a"
  const seededDist = seedPreexistingLeaderRepos(distinctCritic)
  const rDist = await runLaunch({ mission: distinctCritic, desk: seededDist.deskBare, repo: seededDist.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rDist.ok, false)
  assert.equal(rDist.missingSeats.find((m) => m.role === "org-critic").reason, "no_distinct_critic_failure_domain")

  const capSpec = defaultOrgLaunchMission()
  capSpec.judgment.maxRolesPerHost = 1
  const seededCap = seedPreexistingLeaderRepos(capSpec)
  const rCap = await runLaunch({ mission: capSpec, desk: seededCap.deskBare, repo: seededCap.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rCap.ok, false)
  assert.equal(rCap.missingSeats.find((m) => m.role === "parser-builder").reason, "host_capacity_exhausted")

  // Optional (required: false) missing seat + host load/domain/lexicographic tie-breaks + unretained temp workspace cleanup.
  const optSpec = defaultOrgLaunchMission()
  optSpec.judgment.requireDistinctCriticFailureDomain = false
  optSpec.resources.push(
    { id: "host-audit-a", failureDomain: "domain-a", capabilities: ["observe"], authority: ["repo:synthetic/catalog", "role:critique"], available: true },
    { id: "host-audit-d", failureDomain: "domain-d", capabilities: ["observe"], authority: ["repo:synthetic/catalog", "role:critique"], available: true },
    { id: "host-compute-a2", failureDomain: "domain-e", capabilities: ["code", "csv"], authority: ["repo:synthetic/catalog", "role:build"], available: true },
  )
  optSpec.roles.push({
    id: "optional-notes",
    title: "Optional notes seat",
    kind: "worker",
    card: "catalog/optional-notes",
    outcome: "Optional notes file",
    brief: "Write docs/notes.md",
    requiredCapabilities: ["unavailable-cap"],
    requiredAuthority: ["repo:synthetic/catalog"],
    dependsOn: [],
    required: false,
    verify: { command: ["node", "-e", "process.exit(1)"] },
  })
  const seededOpt = seedPreexistingLeaderRepos(optSpec)
  const rOpt = await runLaunch({ mission: optSpec, desk: seededOpt.deskBare, repo: seededOpt.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rOpt.ok, true)
  assert.equal(rOpt.missingSeats.length, 1)
  assert.equal(rOpt.missingSeats[0].role, "optional-notes")
  assert.equal(rOpt.missingSeats[0].required, false)
  // Critic preferred distinct failure domain (domain-c over domain-a, lexicographic host-audit-c over host-audit-d).
  assert.equal(rOpt.critic.host, "host-audit-c")
  // Parser-builder preferred least-loaded host-compute-a2 (load 0) over host-compute-a (load 1 from adopted schema-lead).
  assert.equal(rOpt.orgChart.find((s) => s.role === "parser-builder").host, "host-compute-a2")

  // Unretained workspace (no --workspace/--desk/--repo) cleans up temporary shared root cleanly.
  const twoRoleSpec = defaultOrgLaunchMission()
  twoRoleSpec.roles = twoRoleSpec.roles.filter((r) => r.id !== "schema-lead")
  twoRoleSpec.roles.find((r) => r.id === "parser-builder").dependsOn = []
  twoRoleSpec.roles.find((r) => r.id === "org-critic").dependsOn = ["parser-builder", "report-publisher"]
  twoRoleSpec.judgment.allowPartialProgress = false
  const privateTmp = scratch("org-priv-tmp-")
  const rUnretained = await runLaunch({ mission: twoRoleSpec, host: "copilot", now: NOW, env, pluginRoot, tmpDir: privateTmp })
  assert.equal(rUnretained.ok, true)
  assert.equal(rUnretained.workspace.cleaned, true)
  assert.deepEqual(readdirSync(privateTmp), [])
})

test("concurrent unmodified cold starts elect strictly one writer via Git CAS and halt competing roles with zero duplicate workers", async () => {
  const spec = defaultOrgLaunchMission()
  spec.roles = [
    {
      ...spec.roles.find((r) => r.id === "parser-builder"),
      id: "role-a",
      card: "catalog/role-a",
      dependsOn: [],
    },
    {
      ...spec.roles.find((r) => r.id === "report-publisher"),
      id: "role-b",
      card: "catalog/role-b",
      dependsOn: [], // Parallel root to prove CAS loss halts remaining roles in the loser!
      verify: {
        command: ["node", "-e", "const fs=require('node:fs'); if(!fs.existsSync('reports/résumé-conformité.md')) process.exit(1)"],
        expectedFiles: ["reports/résumé-conformité.md"],
      },
    },
    {
      ...spec.roles.find((r) => r.id === "org-critic"),
      dependsOn: ["role-a", "role-b"],
    },
  ]
  // Pre-seed desk & repo cleanly first so both callers race on role-a's CAS lease simultaneously.
  const ws = path.join(scratch("org-race-"), "ws")
  const seedCli = makeOrgMockCli()
  const seedEnv = makeIsolatedEnv(seedCli)
  // Seed workspace by running with allowPartialProgress=false and no available hosts (seeds repos, spawns 0 workers!).
  const seedOnlySpec = structuredClone(spec)
  seedOnlySpec.judgment.allowPartialProgress = false
  for (const r of seedOnlySpec.resources) r.available = false
  const seeded = await runLaunch({ mission: seedOnlySpec, workspace: ws, host: "copilot", now: NOW, env: seedEnv, pluginRoot })
  assert.equal(seeded.workersSpawned, 0)
  assert.equal(seeded.leasesMutated, 0)

  const cli = makeOrgMockCli({ delayMs: 250 })
  const env = makeIsolatedEnv(cli)
  const [a, b] = await Promise.all([
    runLaunch({ mission: spec, desk: path.join(ws, "desk.git"), repo: path.join(ws, "repo.git"), host: "copilot", now: NOW, env, pluginRoot }),
    runLaunch({ mission: spec, desk: path.join(ws, "desk.git"), repo: path.join(ws, "repo.git"), host: "copilot", now: NOW, env, pluginRoot }),
  ])
  const results = [a, b]
  const winner = results.find((r) => r.ok)
  const loser = results.find((r) => !r.ok)
  assert.ok(winner, "one concurrent caller must win")
  assert.ok(loser, "the competing caller must fail closed")
  assert.equal(winner.workersSpawned, 2)
  assert.equal(loser.workersSpawned, 0)
  assert.equal(loser.leasesMutated, 0)
  assert.equal(loser.orgChart.find((s) => s.role === "role-a").seatStatus, "held")
})

test("wrong-output control, cross-role regression guard, and worker/observer/publication failure modes fail closed", async () => {
  // 1. Wrong output on parser-builder skips observer & blocks downstream report-publisher while leaving repo.git untouched.
  const spec = defaultOrgLaunchMission()
  const sWrong = seedPreexistingLeaderRepos(spec)
  const rWrong = await runLaunch({
    mission: spec,
    desk: sWrong.deskBare,
    repo: sWrong.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({ workerBehaviors: { "parser-builder": "wrong_output" } })),
    pluginRoot,
  })
  assert.equal(rWrong.ok, false)
  assert.equal(rWrong.action, "rejected_verification")
  assert.equal(rWrong.workersSpawned, 1)
  assert.equal(rWrong.observersSpawned, 0)
  assert.equal(rWrong.target.headCommit, sWrong.baselineSha)
  assert.equal(rWrong.orgChart.find((s) => s.role === "parser-builder").seatStatus, "rejected")
  assert.equal(rWrong.orgChart.find((s) => s.role === "report-publisher").holdReason, "waiting_on_handoff:parser-builder")

  // 2. Cross-role regression: report-publisher breaks schema-lead's schema/expense-schema.json while passing its own check!
  const sReg = seedPreexistingLeaderRepos(spec)
  const rReg = await runLaunch({
    mission: spec,
    desk: sReg.deskBare,
    repo: sReg.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({ workerBehaviors: { "report-publisher": "break_upstream_and_report" } })),
    pluginRoot,
  })
  assert.equal(rReg.ok, false)
  assert.equal(rReg.action, "rejected_verification")
  assert.match(rReg.holdReason, /^regression_broke_verified_role:schema-lead:/u)
  assert.equal(rReg.orgChart.find((s) => s.role === "parser-builder").seatStatus, "launched")
  assert.equal(rReg.orgChart.find((s) => s.role === "report-publisher").seatStatus, "rejected")

  // 3. Worker failure modes: timeout, exit_fail, no_commit, amend_baseline, dirty_tree, commit_symlink, mutate_shared, observer mutate, observer reject.
  for (const [behavior, expectedReason] of [
    ["timeout", "worker_timeout"],
    ["exit_fail", "worker_exit_closed_2"],
    ["no_commit", "worker_made_no_commit"],
    ["amend_baseline", "worker_rewrote_baseline_history"],
    ["dirty_tree", "worker_left_uncommitted_changes"],
    ["commit_symlink", "symlink_not_allowed:badlink.md"],
  ]) {
    const s = seedPreexistingLeaderRepos(spec)
    const r = await runLaunch({
      mission: spec,
      desk: s.deskBare,
      repo: s.repoBare,
      host: "copilot",
      timeoutMs: behavior === "timeout" ? 1000 : 30_000,
      now: NOW,
      env: makeIsolatedEnv(makeOrgMockCli({ workerBehaviors: { "parser-builder": behavior } })),
      pluginRoot,
    })
    assert.equal(r.ok, false)
    assert.equal(r.orgChart.find((seat) => seat.role === "parser-builder").holdReason, expectedReason)
  }

  const sMut = seedPreexistingLeaderRepos(spec)
  const rMut = await runLaunch({
    mission: spec,
    desk: sMut.deskBare,
    repo: sMut.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({ workerBehaviors: { "parser-builder": "mutate_shared" }, sharedRepoForAttack: sMut.repoBare })),
    pluginRoot,
  })
  assert.equal(rMut.ok, false)
  assert.match(rMut.orgChart.find((seat) => seat.role === "parser-builder").holdReason, /unauthorized_shared_repo_mutation;shared_target_mutated/u)

  for (const [obsBehavior, match] of [["mutate", /observer_mutated_target_files/u], ["reject", /observer_rejected:/u]]) {
    const s = seedPreexistingLeaderRepos(spec)
    const r = await runLaunch({
      mission: spec,
      desk: s.deskBare,
      repo: s.repoBare,
      host: "copilot",
      now: NOW,
      env: makeIsolatedEnv(makeOrgMockCli({ observerBehaviors: { "catalog/parser-builder": obsBehavior } })),
      pluginRoot,
    })
    assert.equal(r.ok, false)
    assert.match(r.orgChart.find((seat) => seat.role === "parser-builder").holdReason, match)
  }

  // 4. Mid-run publication fencing: lease stolen before publish, target moved before publish, desk card modified before publish, and desk blocked-publish conflict.
  const mutateDeskCard = (deskBare, relCard, msg) => {
    const c = scratch("desk-interferer-")
    runGit(c, ["clone", "-q", "-b", "main", deskBare, "d"])
    const d = path.join(c, "d")
    runGit(d, ["config", "user.name", "Interferer"])
    runGit(d, ["config", "user.email", "i@example.invalid"])
    const f = path.join(d, ...relCard.split("/"), "task.md")
    writeFileSync(f, `${readFileSync(f, "utf8")}\n<!-- modified -->\n`, "utf8")
    runGit(d, ["add", "-A"])
    runGit(d, ["commit", "-q", "-m", msg])
    runGit(d, ["push", "-q", "origin", "main"])
  }
  const deleteLeaseRef = (deskBare, card) => {
    const refs = runGit(deskBare, ["for-each-ref", "--format=%(refname)", "refs/leases/"], { bare: true }).split(/\r?\n/u).filter(Boolean)
    for (const ref of refs) runGit(deskBare, ["update-ref", "-d", ref], { bare: true })
  }

  // Lease deleted while worker runs -> lease_invalid_before_publish:no_lease.
  const sLease = seedPreexistingLeaderRepos(spec)
  const rLease = await runLaunch({
    mission: spec,
    desk: sLease.deskBare,
    repo: sLease.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:worker") { const refs = spawnSync("git", ["--git-dir", ${JSON.stringify(sLease.deskBare)}, "for-each-ref", "--format=%(refname)", "refs/leases/"], { encoding: "utf8" }).stdout.trim().split(/\\r?\\n/u).filter(Boolean); for (const r of refs) spawnSync("git", ["--git-dir", ${JSON.stringify(sLease.deskBare)}, "update-ref", "-d", r]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rLease.ok, false)
  assert.match(rLease.orgChart.find((s) => s.role === "parser-builder").holdReason, /^lease_invalid_before_publish:no_lease$/u)

  // Target branch moved during observer -> target_push_rejected.
  const sTarget = seedPreexistingLeaderRepos(spec)
  const rTarget = await runLaunch({
    mission: spec,
    desk: sTarget.deskBare,
    repo: sTarget.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:observer") { const tmp = ${JSON.stringify(scratch("target-mover-"))}; spawnSync("git", ["-C", tmp, "clone", "-q", "-b", "main", ${JSON.stringify(sTarget.repoBare)}, "r"]); const r = path.join(tmp, "r"); spawnSync("git", ["-C", r, "config", "user.name", "M"]); spawnSync("git", ["-C", r, "config", "user.email", "m@example.invalid"]); writeFileSync(path.join(r, "moved.txt"), "1"); spawnSync("git", ["-C", r, "add", "moved.txt"]); spawnSync("git", ["-C", r, "commit", "-q", "-m", "move"]); spawnSync("git", ["-C", r, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rTarget.ok, false)
  assert.equal(rTarget.orgChart.find((s) => s.role === "parser-builder").holdReason, "target_push_rejected")

  // Desk card modified concurrently before verified publish -> desk_publish_failed:card_modified_concurrently.
  const sDeskPub = seedPreexistingLeaderRepos(spec)
  const deskMutTmp1 = scratch("desk-mut-1-")
  const rDeskPub = await runLaunch({
    mission: spec,
    desk: sDeskPub.deskBare,
    repo: sDeskPub.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:observer") { const t = ${JSON.stringify(deskMutTmp1)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sDeskPub.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); const f = path.join(d, "catalog", "parser-builder", "task.md"); writeFileSync(f, readFileSync(f, "utf8") + "\\n<!-- race -->\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "race"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rDeskPub.ok, false)
  assert.equal(rDeskPub.orgChart.find((s) => s.role === "parser-builder").holdReason, "desk_publish_failed:card_modified_concurrently")

  // Desk card modified concurrently before blocked publish -> desk_blocked_publish_failed.
  const sDeskBlk = seedPreexistingLeaderRepos(spec)
  const deskMutTmp2 = scratch("desk-mut-2-")
  const rDeskBlk = await runLaunch({
    mission: spec,
    desk: sDeskBlk.deskBare,
    repo: sDeskBlk.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      workerBehaviors: { "parser-builder": "wrong_output" },
      onCallScript: `if (agent === "desk:worker") { const t = ${JSON.stringify(deskMutTmp2)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sDeskBlk.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); const f = path.join(d, "catalog", "parser-builder", "task.md"); writeFileSync(f, readFileSync(f, "utf8") + "\\n<!-- race -->\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "race"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rDeskBlk.ok, false)
  assert.match(rDeskBlk.orgChart.find((s) => s.role === "parser-builder").holdReason, /desk_blocked_publish_failed:card_modified_concurrently/u)
  assert.ok(typeof mutateDeskCard === "function" && typeof deleteLeaseRef === "function")
})

test("independent org criticism failure, mutation, timeout, authority drift, umbrella collision, and log-rejection controls fail closed", async () => {
  const spec = defaultOrgLaunchMission()
  // Run executable seats ONCE (with critic offline so critic is skipped), then cpSync this pre-critic verified state across all critic-control tests!
  const prepSpec = defaultOrgLaunchMission()
  prepSpec.resources.find((r) => r.id === "host-audit-c").available = false
  const prepBase = seedPreexistingLeaderRepos(prepSpec, { includeUmbrella: true })
  const prepRun = await runLaunch({ mission: prepSpec, desk: prepBase.deskBare, repo: prepBase.repoBare, host: "copilot", now: NOW, env: makeIsolatedEnv(makeOrgMockCli()), pluginRoot })
  assert.equal(prepRun.ok, false)
  assert.equal(prepRun.progress.verifiedRequired, 3)
  assert.equal(prepRun.critic.skipped, true)
  const freshPreCritic = () => cloneSeeded(prepBase)

  // 1. Critic rejection persisted -> ok: false, action: rejected_org_criticism; subsequent cold rerun sees org_critic_rejected_in_log (0 observers!).
  const sRej = freshPreCritic()
  const envRej = makeIsolatedEnv(makeOrgMockCli({ criticBehavior: "reject" }))
  const rRej = await runLaunch({ mission: spec, desk: sRej.deskBare, repo: sRej.repoBare, host: "copilot", now: NOW, env: envRej, pluginRoot })
  assert.equal(rRej.ok, false)
  assert.equal(rRej.action, "rejected_org_criticism")
  assert.equal(rRej.critic.verified, false)
  assert.equal(rRej.critic.persistedRecord, true)

  const rRejAgain = await runLaunch({ mission: spec, desk: sRej.deskBare, repo: sRej.repoBare, host: "copilot", now: NOW + 1000, env: makeIsolatedEnv(makeOrgMockCli()), pluginRoot })
  assert.equal(rRejAgain.ok, false)
  assert.equal(rRejAgain.action, "held_unauditable_effect")
  assert.equal(rRejAgain.holdReason, "org_critic_rejected_in_log")
  assert.equal(rRejAgain.observersSpawned, 0)

  // 2. Critic blocker finding, mutation, timeout, exit_fail, invalid_json.
  for (const [behavior, match] of [
    ["blocker_with_verified", /critic_blocker_finding/u],
    ["mutate", /critic_mutated_target_files/u],
    ["timeout", /critic_timeout/u],
    ["exit_fail", /critic_failed_closed_2/u],
    ["invalid_json", /critic_invalid_json/u],
  ]) {
    const s = freshPreCritic()
    const r = await runLaunch({
      mission: spec,
      desk: s.deskBare,
      repo: s.repoBare,
      host: "copilot",
      timeoutMs: behavior === "timeout" ? 1000 : 30_000,
      now: NOW,
      env: makeIsolatedEnv(makeOrgMockCli({ criticBehavior: behavior })),
      pluginRoot,
    })
    assert.equal(r.ok, false)
    assert.equal(r.action, "rejected_org_criticism")
    assert.match(r.holdReason, match)
  }

  // 3. Authority drift while org critic runs: target repo changed, umbrella card modified concurrently, and post-push desk rejection (cross-platform spawnSync wrapper!).
  const sDriftTarget = freshPreCritic()
  const driftT1 = scratch("drift-t1-")
  const rDriftT = await runLaunch({
    mission: spec,
    desk: sDriftTarget.deskBare,
    repo: sDriftTarget.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (prompt.includes("organization critic")) { const t = ${JSON.stringify(driftT1)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sDriftTarget.repoBare)}, "r"]); const r = path.join(t, "r"); spawnSync("git", ["-C", r, "config", "user.name", "M"]); spawnSync("git", ["-C", r, "config", "user.email", "m@example.invalid"]); writeFileSync(path.join(r, "drift.txt"), "1"); spawnSync("git", ["-C", r, "add", "drift.txt"]); spawnSync("git", ["-C", r, "commit", "-q", "-m", "drift"]); spawnSync("git", ["-C", r, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rDriftT.ok, false)
  assert.equal(rDriftT.action, "held_authority_changed")
  assert.match(rDriftT.holdReason, /target_repo_changed/u)

  const sDriftUmb = freshPreCritic()
  const driftT2 = scratch("drift-t2-")
  const rDriftU = await runLaunch({
    mission: spec,
    desk: sDriftUmb.deskBare,
    repo: sDriftUmb.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (prompt.includes("organization critic")) { const t = ${JSON.stringify(driftT2)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sDriftUmb.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); const f = path.join(d, "catalog", "expense-catalog-org", "task.md"); writeFileSync(f, readFileSync(f, "utf8") + "\\n<!-- race -->\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "race"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rDriftU.ok, false)
  assert.equal(rDriftU.action, "held_authority_changed")
  assert.match(rDriftU.holdReason, /umbrella_card_modified_concurrently/u)

  // Post-critic desk push failure (cross-platform: reject git push via spawnSyncImpl without POSIX shell hooks!).
  const sPushFail = freshPreCritic()
  const rPushFail = await runLaunch({
    mission: spec,
    desk: sPushFail.deskBare,
    repo: sPushFail.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli()),
    pluginRoot,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && Array.isArray(args) && args.includes("push") && args.some((a) => a.includes("HEAD:refs/heads/main"))) {
        return { status: 1, stdout: "", stderr: "simulated desk push refusal" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(rPushFail.ok, false)
  assert.equal(rPushFail.action, "held_observer_publish_failed")
  assert.match(rPushFail.holdReason, /org_critic_publish_failed:desk_push_conflict/u)

  // 4. Umbrella card collision with an unrelated card & unreadable umbrella card.
  const sCol = seedPreexistingLeaderRepos(spec)
  const colTmp = scratch("col-tmp-")
  runGit(colTmp, ["clone", "-q", "-b", "main", sCol.deskBare, "d"])
  const colDesk = path.join(colTmp, "d")
  runGit(colDesk, ["config", "user.name", "U"])
  runGit(colDesk, ["config", "user.email", "u@example.invalid"])
  const uDir = path.join(colDesk, spec.mission.track, spec.mission.id)
  mkdirSync(uDir, { recursive: true })
  writeFileSync(path.join(uDir, "task.md"), "---\nschema_version: 1\ntitle: \"Unrelated\"\nstatus: processing\n---\n\n# Unrelated\n", "utf8")
  runGit(colDesk, ["add", "-A"])
  runGit(colDesk, ["commit", "-q", "-m", "unrelated card"])
  runGit(colDesk, ["push", "-q", "origin", "main"])
  const rCol = await runLaunch({ mission: spec, desk: sCol.deskBare, repo: sCol.repoBare, host: "copilot", now: NOW, env: makeIsolatedEnv(makeOrgMockCli()), pluginRoot })
  assert.equal(rCol.ok, false)
  assert.equal(rCol.holdReason, "umbrella_card_collision")

  writeFileSync(path.join(uDir, "task.md"), "---\n<<<<<<< HEAD\nstatus: done\n---\n", "utf8")
  runGit(colDesk, ["add", "-A"])
  runGit(colDesk, ["commit", "-q", "-m", "corrupt umbrella"])
  runGit(colDesk, ["push", "-q", "origin", "main"])
  const rUnr = await runLaunch({ mission: spec, desk: sCol.deskBare, repo: sCol.repoBare, host: "copilot", now: NOW, env: makeIsolatedEnv(makeOrgMockCli()), pluginRoot })
  assert.equal(rUnr.ok, false)
  assert.equal(rUnr.holdReason, "umbrella_card_unreadable")
})

test("adopted leader edge cases, active leader adoption, prior leases, tamper checks, and preflight guards", async () => {
  const spec = defaultOrgLaunchMission()
  const env = makeIsolatedEnv(makeOrgMockCli())

  // 1. Preexisting done leader WITHOUT observer log yet & WITHOUT validator -> blind desk:observer runs (0 workers!) & persists fail-closed; offline host still adopted!
  const offlineSpec = defaultOrgLaunchMission()
  offlineSpec.resources.push({ id: "host-offline-lead", failureDomain: "domain-z", capabilities: ["csv"], authority: ["repo:synthetic/catalog"], available: false })
  const sNoLog = seedPreexistingLeaderRepos(offlineSpec, { includeObserverLog: false, validator: null, leaderHost: "host-offline-lead" })
  const rNoLog = await runLaunch({ mission: offlineSpec, desk: sNoLog.deskBare, repo: sNoLog.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rNoLog.ok, true)
  assert.equal(rNoLog.orgChart.find((s) => s.role === "schema-lead").seatStatus, "adopted")
  assert.equal(rNoLog.orgChart.find((s) => s.role === "schema-lead").host, "host-offline-lead")
  assert.equal(rNoLog.observersSpawned, 4) // adopted schema-lead + parser-builder + report-publisher + org-critic

  // Adopted leader observer rejection, authority drift, and publish failure.
  const sAdoptRej = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const rAdoptRej = await runLaunch({
    mission: spec,
    desk: sAdoptRej.deskBare,
    repo: sAdoptRej.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({ observerBehaviors: { "catalog/schema-lead": "reject" } })),
    pluginRoot,
  })
  assert.equal(rAdoptRej.ok, false)
  assert.equal(rAdoptRej.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_leader_observer_rejected")

  const sAdoptDrift = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const adTmp = scratch("ad-drift-")
  const rAdoptDrift = await runLaunch({
    mission: spec,
    desk: sAdoptDrift.deskBare,
    repo: sAdoptDrift.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:observer" && prompt.includes("catalog/schema-lead")) { const t = ${JSON.stringify(adTmp)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sAdoptDrift.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); const f = path.join(d, "catalog", "schema-lead", "task.md"); writeFileSync(f, readFileSync(f, "utf8") + "\\n<!-- race -->\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "race"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rAdoptDrift.ok, false)
  assert.match(rAdoptDrift.orgChart.find((s) => s.role === "schema-lead").holdReason, /^adopted_authority_changed:card_modified_concurrently$/u)

  const sAdoptHook = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const rAdoptHook = await runLaunch({
    mission: spec,
    desk: sAdoptHook.deskBare,
    repo: sAdoptHook.repoBare,
    host: "copilot",
    now: NOW,
    env,
    pluginRoot,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && Array.isArray(args) && args.includes("push") && args.some((a) => a.includes("HEAD:refs/heads/main"))) {
        return { status: 1, stdout: "", stderr: "simulated desk push refusal" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(rAdoptHook.ok, false)
  assert.match(rAdoptHook.orgChart.find((s) => s.role === "schema-lead").holdReason, /^adopted_observer_publish_failed:/u)

  // 2. Adopted leader unauthorized / unknown host / missing identity / exceeds capacity / commit mismatch / primary failure / observer rejected in log.
  const sUnauth = seedPreexistingLeaderRepos(spec, { leaderHost: "unknown-host" })
  const rUnauth = await runLaunch({ mission: spec, desk: sUnauth.deskBare, repo: sUnauth.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rUnauth.ok, false)
  assert.equal(rUnauth.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_leader_unauthorized")

  const sNoId = seedPreexistingLeaderRepos(spec, { leaderOwner: null, leaderHost: null })
  const rNoId = await runLaunch({ mission: spec, desk: sNoId.deskBare, repo: sNoId.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rNoId.ok, false)
  assert.equal(rNoId.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_leader_identity_missing")

  // Two preexisting done leaders on host-compute-a with maxRolesPerHost: 1 -> second exceeds capacity!
  const sTwoDone = seedPreexistingLeaderRepos(spec)
  const capTwoSpec = defaultOrgLaunchMission()
  capTwoSpec.judgment.maxRolesPerHost = 1
  // Add a second done role on host-compute-a by editing parser-builder card to status: done at baselineSha
  const tdTmp = scratch("td-tmp-")
  runGit(tdTmp, ["clone", "-q", "-b", "main", sTwoDone.deskBare, "d"])
  const tdDesk = path.join(tdTmp, "d")
  runGit(tdDesk, ["config", "user.name", "U"])
  runGit(tdDesk, ["config", "user.email", "u@example.invalid"])
  writeFileSync(path.join(tdDesk, "catalog", "parser-builder", "task.md"), `---\nschema_version: 1\ntitle: "P"\nstatus: done\nowner: "lead-2"\nhost: "host-compute-a"\nvalidator: "desk:observer"\nevidence:\n  kind: commit\n  ref: ${JSON.stringify(sTwoDone.baselineSha)}\n  recorded_at: ${JSON.stringify(new Date(NOW).toISOString())}\n---\n\n# P\n`, "utf8")
  runGit(tdDesk, ["add", "-A"])
  runGit(tdDesk, ["commit", "-q", "-m", "second done on same host"])
  runGit(tdDesk, ["push", "-q", "origin", "main"])
  const rCapTwo = await runLaunch({ mission: capTwoSpec, desk: sTwoDone.deskBare, repo: sTwoDone.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rCapTwo.ok, false)
  assert.equal(rCapTwo.orgChart.find((s) => s.role === "parser-builder").holdReason, "adopted_leader_exceeds_host_capacity")

  // Declared done with failing primary check (maxRolesPerHost: 2 so it reaches primary check!).
  const rFailPrimary = await runLaunch({ mission: spec, desk: sTwoDone.deskBare, repo: sTwoDone.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rFailPrimary.ok, false)
  assert.equal(rFailPrimary.orgChart.find((s) => s.role === "parser-builder").holdReason, "declared_done_failed_primary_check")

  // Declared done with commit mismatch (bogus SHA).
  writeFileSync(path.join(tdDesk, "catalog", "parser-builder", "task.md"), `---\nschema_version: 1\ntitle: "P"\nstatus: done\nowner: "lead-2"\nhost: "host-compute-a"\nvalidator: "desk:observer"\nevidence:\n  kind: commit\n  ref: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"\n---\n\n# P\n`, "utf8")
  runGit(tdDesk, ["add", "-A"])
  runGit(tdDesk, ["commit", "-q", "-m", "bad commit ref"])
  runGit(tdDesk, ["push", "-q", "origin", "main"])
  const rBadRef = await runLaunch({ mission: spec, desk: sTwoDone.deskBare, repo: sTwoDone.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rBadRef.ok, false)
  assert.equal(rBadRef.orgChart.find((s) => s.role === "parser-builder").holdReason, "declared_done_commit_mismatch")

  // Declared done with observer rejection in log.md.
  const sObsRejLog = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const orTmp = scratch("or-tmp-")
  runGit(orTmp, ["clone", "-q", "-b", "main", sObsRejLog.deskBare, "d"])
  const orDesk = path.join(orTmp, "d")
  runGit(orDesk, ["config", "user.name", "U"])
  runGit(orDesk, ["config", "user.email", "u@example.invalid"])
  writeFileSync(path.join(orDesk, "catalog", "schema-lead", "log.md"), `- Observer: desk:observer | commit: ${sObsRejLog.baselineSha} | evidence_supported: false\n`, "utf8")
  runGit(orDesk, ["add", "-A"])
  runGit(orDesk, ["commit", "-q", "-m", "rejected log"])
  runGit(orDesk, ["push", "-q", "origin", "main"])
  const rObsRejLog = await runLaunch({ mission: spec, desk: sObsRejLog.deskBare, repo: sObsRejLog.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rObsRejLog.ok, false)
  assert.equal(rObsRejLog.orgChart.find((s) => s.role === "schema-lead").holdReason, "declared_done_observer_rejected_in_log")

  // 3. Tip tamper check: extra unrecorded commit past verified schema-lead -> unrecorded_commits_past_verified_roles!
  const sTamper = seedPreexistingLeaderRepos(spec)
  const tpTmp = scratch("tp-tmp-")
  runGit(tpTmp, ["clone", "-q", "-b", "main", sTamper.repoBare, "r"])
  const tpRepo = path.join(tpTmp, "r")
  runGit(tpRepo, ["config", "user.name", "T"])
  runGit(tpRepo, ["config", "user.email", "t@example.invalid"])
  writeFileSync(path.join(tpRepo, "rogue.txt"), "tamper", "utf8")
  runGit(tpRepo, ["add", "rogue.txt"])
  runGit(tpRepo, ["commit", "-q", "-m", "unrecorded commit"])
  runGit(tpRepo, ["push", "-q", "origin", "main"])
  const rTamper = await runLaunch({ mission: spec, desk: sTamper.deskBare, repo: sTamper.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rTamper.ok, false)
  assert.equal(rTamper.holdReason, "unrecorded_commits_past_verified_roles")
  assert.equal(rTamper.workersSpawned, 0)

  // Tamper that ALSO breaks schema-lead's check at HEAD -> declared_done_regressed_at_head!
  writeFileSync(path.join(tpRepo, "schema", "expense-schema.json"), "{\"baseCurrency\":\"JPY\"}\n", "utf8")
  runGit(tpRepo, ["add", "schema/expense-schema.json"])
  runGit(tpRepo, ["commit", "-q", "-m", "break schema at HEAD"])
  runGit(tpRepo, ["push", "-q", "origin", "main"])
  const rRegHead = await runLaunch({ mission: spec, desk: sTamper.deskBare, repo: sTamper.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rRegHead.ok, false)
  assert.equal(rRegHead.orgChart.find((s) => s.role === "schema-lead").holdReason, "declared_done_regressed_at_head")

  // 4. Active existing leader adoption (`lease.state === "held"` on authorized available host) & unauthorized/unknown prior lease!
  const sActive = seedPreexistingLeaderRepos(spec)
  const actTmp = scratch("act-tmp-")
  const leaseHome = path.join(actTmp, "copilot-home")
  const sessionId = "active-leader-session-1"
  mkdirSync(path.join(leaseHome, "session-state", sessionId), { recursive: true })
  writeFileSync(path.join(leaseHome, "session-state", sessionId, "events.jsonl"), `${JSON.stringify({ type: "session.start", timestamp: new Date(NOW).toISOString() })}\n`, "utf8")
  runGit(actTmp, ["clone", "-q", "-b", "main", sActive.deskBare, "d"])
  await claimCard({ authority: path.join(actTmp, "d"), host: "host-compute-a", card: "catalog/parser-builder", owner: sessionId, repo: "local/target", branch: "main", now: NOW, env: { ...env, COPILOT_HOME: leaseHome }, push: () => ({ state: "none" }), allowTakeover: false })
  const rActive = await runLaunch({ mission: spec, desk: sActive.deskBare, repo: sActive.repoBare, host: "copilot", now: NOW + 1000, env, pluginRoot, leaseCopilotHome: leaseHome })
  assert.equal(rActive.ok, false)
  assert.equal(rActive.action, "held_active_leader")
  assert.equal(rActive.workersSpawned, 0)
  assert.equal(rActive.leasesMutated, 0)
  const activeSeat = rActive.orgChart.find((s) => s.role === "parser-builder")
  assert.equal(activeSeat.seatStatus, "adopted")
  assert.equal(activeSeat.active, true)
  assert.equal(activeSeat.owner, sessionId)
  assert.equal(rActive.orgChart.find((s) => s.role === "report-publisher").holdReason, "waiting_on_handoff:parser-builder")
  // Same active-leader check with unlimited maxRolesPerHost (omitted) and default allowPartialProgress (omitted).
  const activeUnlimited = structuredClone(spec)
  delete activeUnlimited.judgment.maxRolesPerHost
  delete activeUnlimited.judgment.allowPartialProgress
  const rActiveUnlim = await runLaunch({ mission: activeUnlimited, desk: sActive.deskBare, repo: sActive.repoBare, host: "copilot", now: NOW + 1000, env, pluginRoot, leaseCopilotHome: leaseHome })
  assert.equal(rActiveUnlim.ok, false)
  assert.equal(rActiveUnlim.action, "held_active_leader")
  assert.equal(rActiveUnlim.orgChart.find((s) => s.role === "parser-builder").active, true)

  // Active lease on a DIFFERENT host (host-compute-b, which lacks parser-builder's capabilities) -> held_unauthorized_or_unavailable_lease!
  const sBadActive = seedPreexistingLeaderRepos(spec)
  const baTmp = scratch("ba-tmp-")
  runGit(baTmp, ["clone", "-q", "-b", "main", sBadActive.deskBare, "d"])
  await claimCard({ authority: path.join(baTmp, "d"), host: "host-compute-b", card: "catalog/parser-builder", owner: sessionId, repo: "local/target", branch: "main", now: NOW, env: { ...env, COPILOT_HOME: leaseHome }, push: () => ({ state: "none" }), allowTakeover: false })
  const rBadActive = await runLaunch({ mission: spec, desk: sBadActive.deskBare, repo: sBadActive.repoBare, host: "copilot", now: NOW + 1000, env, pluginRoot, leaseCopilotHome: leaseHome })
  assert.equal(rBadActive.ok, false)
  assert.equal(rBadActive.orgChart.find((s) => s.role === "parser-builder").holdReason, "held_unauthorized_or_unavailable_lease")

  // Unknown prior lease (no local session history) -> held (unknown_writer_state).
  const rUnknownLease = await runLaunch({ mission: spec, desk: sBadActive.deskBare, repo: sBadActive.repoBare, host: "copilot", now: NOW + 1000, env, pluginRoot })
  assert.equal(rUnknownLease.ok, false)
  assert.equal(rUnknownLease.orgChart.find((s) => s.role === "parser-builder").holdReason, "unknown_writer_state")

  // 5. Missing branch, dirty HEAD symlink, missing/unreadable/non-open/evidence-on-open card, and uncalibrated baseline!
  const missingBranchSpec = defaultOrgLaunchMission()
  missingBranchSpec.mission.branch = "no-such-branch"
  const rNoBranch = await runLaunch({ mission: missingBranchSpec, desk: sActive.deskBare, repo: sActive.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rNoBranch.ok, false)
  assert.equal(rNoBranch.holdReason, "target_branch_missing")

  const sSym = seedPreexistingLeaderRepos(spec)
  const symTmp = scratch("sym-tmp-")
  runGit(symTmp, ["clone", "-q", "-b", "main", sSym.repoBare, "r"])
  const symRepo = path.join(symTmp, "r")
  runGit(symRepo, ["config", "user.name", "S"])
  runGit(symRepo, ["config", "user.email", "s@example.invalid"])
  const oid = spawnSync("git", ["-C", symRepo, "hash-object", "-w", "--stdin"], { input: "README.md", encoding: "utf8" }).stdout.trim()
  runGit(symRepo, ["update-index", "--add", "--cacheinfo", `120000,${oid},sym.md`])
  runGit(symRepo, ["commit", "-q", "-m", "add symlink"])
  runGit(symRepo, ["push", "-q", "origin", "main"])
  const rSym = await runLaunch({ mission: spec, desk: sSym.deskBare, repo: sSym.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rSym.ok, false)
  assert.match(rSym.holdReason, /^symlink_not_allowed:sym\.md$/u)

  // Missing card, unreadable card (merge conflict markers), non-open card, evidence-on-open card, and uncalibrated baseline.
  const sCards = seedPreexistingLeaderRepos(spec)
  const cTmp = scratch("cards-tmp-")
  runGit(cTmp, ["clone", "-q", "-b", "main", sCards.deskBare, "d"])
  const cDesk = path.join(cTmp, "d")
  runGit(cDesk, ["config", "user.name", "C"])
  runGit(cDesk, ["config", "user.email", "c@example.invalid"])
  writeFileSync(path.join(cDesk, "catalog", "parser-builder", "task.md"), "---\n<<<<<<< HEAD\nstatus: processing\n---\n", "utf8")
  writeFileSync(path.join(cDesk, "catalog", "report-publisher", "task.md"), "---\nschema_version: 1\ntitle: \"R\"\nstatus: archived\n---\n\n# R\n", "utf8")
  runGit(cDesk, ["add", "-A"])
  runGit(cDesk, ["commit", "-q", "-m", "bad role cards"])
  runGit(cDesk, ["push", "-q", "origin", "main"])
  const rBadCards = await runLaunch({ mission: spec, desk: sCards.deskBare, repo: sCards.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rBadCards.ok, false)
  assert.equal(rBadCards.orgChart.find((s) => s.role === "parser-builder").holdReason, "card_unreadable")
  assert.equal(rBadCards.orgChart.find((s) => s.role === "report-publisher").holdReason, "card_status_not_open_archived")

  // Remove parser-builder card completely (card_missing) + put evidence on open report-publisher card.
  runGit(cDesk, ["rm", "-q", "-r", "catalog/parser-builder"])
  writeFileSync(path.join(cDesk, "catalog", "report-publisher", "task.md"), "---\nschema_version: 1\ntitle: \"R\"\nstatus: processing\nevidence:\n  kind: commit\n  ref: \"abc\"\n---\n\n# R\n", "utf8")
  runGit(cDesk, ["add", "-A"])
  runGit(cDesk, ["commit", "-q", "-m", "missing + evidence on open"])
  runGit(cDesk, ["push", "-q", "origin", "main"])
  const rBadCards2 = await runLaunch({ mission: spec, desk: sCards.deskBare, repo: sCards.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rBadCards2.ok, false)
  assert.equal(rBadCards2.orgChart.find((s) => s.role === "parser-builder").holdReason, "card_missing")
  assert.equal(rBadCards2.orgChart.find((s) => s.role === "report-publisher").holdReason, "evidence_present_on_non_done_card")

  // Uncalibrated baseline: open role whose verify.command already passes on seed HEAD (schema-lead open in fresh --workspace!).
  const uncalWs = path.join(scratch("uncal-"), "ws")
  const rUncal = await runLaunch({ mission: spec, workspace: uncalWs, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rUncal.ok, false)
  assert.equal(rUncal.orgChart.find((s) => s.role === "schema-lead").holdReason, "unrecorded_passing_effect_or_uncalibrated_check")
  assert.equal(rUncal.workersSpawned, 0)
})

test("validateOrgLaunchMission and parseOrgCriticReport reject every invalid schema, cycle, overlap, shortcut, and ungrounded citation", async () => {
  const valid = defaultOrgLaunchMission()
  assert.equal(isOrgMissionSpec(valid), true)
  assert.equal(isOrgMissionSpec(null), false)
  assert.equal(isOrgMissionSpec({ card: "a/b" }), false)

  const checkInvalid = async (mutate, pattern) => {
    const copy = structuredClone(valid)
    const target = mutate(copy) ?? copy
    await assert.rejects(
      () => runLaunch({ mission: target, host: "copilot", now: NOW, env: makeIsolatedEnv(makeOrgMockCli()), pluginRoot }),
      (err) => err?.shape?.code === "launch-mission-invalid" && pattern.test(err.message),
    )
  }

  await checkInvalid((s) => { s.card = "a/b" }, /cannot mix single-job/u)
  await checkInvalid((s) => { s.schemaVersion = 2 }, /unknown top-level key/u)
  await checkInvalid((s) => { s.org = { id: "x" } }, /unknown top-level key/u)
  await checkInvalid(() => ({ ...defaultLaunchMission(), roles: [] }), /cannot mix single-job/u)
  await checkInvalid(() => ({ roles: [valid.roles[0]] }), /mission must be a JSON object/u)
  await checkInvalid((s) => { s.passed = true }, /cannot declare passed or verified/u)

  // Strict single-job allowlist: validateLaunchMission never silently strips org or unknown keys.
  assert.throws(
    () => validateLaunchMission({ ...defaultLaunchMission(), roles: [] }),
    (err) => err?.shape?.code === "launch-mission-invalid" && /unknown or mixed top-level key/u.test(err.message),
  )
  assert.throws(
    () => validateLaunchMission({ ...defaultLaunchMission(), schemaVersion: 2 }),
    (err) => err?.shape?.code === "launch-mission-invalid" && /unknown or mixed top-level key/u.test(err.message),
  )
  assert.equal(isOrgMissionSpec({ org: {} }), true)
  await checkInvalid((s) => { s.mission = null }, /mission must be a JSON object/u)
  await checkInvalid((s) => { s.mission.verified = true }, /cannot declare passed or verified/u)
  await checkInvalid((s) => { s.mission.extra = 1 }, /mission contains unknown key/u)
  await checkInvalid((s) => { s.mission.seed.extra = 1 }, /mission\.seed contains unknown key/u)
  await checkInvalid((s) => { s.resources[0].extra = 1 }, /resources\[0\] contains unknown key/u)
  await checkInvalid((s) => { s.judgment.requireDistinctCriticFailureDomains = true }, /judgment contains unknown key/u)
  await checkInvalid((s) => { s.roles[0].extra = 1 }, /roles\[0\] contains unknown key/u)
  await checkInvalid((s) => { s.roles[0].verify.extra = 1 }, /roles\[0\]\.verify contains unknown key/u)
  await checkInvalid((s) => { s.mission.id = "../bad" }, /mission\.id/u)
  await checkInvalid((s) => { s.mission.track = "bad/track" }, /mission\.track/u)
  await checkInvalid((s) => { s.mission.title = "" }, /mission\.title/u)
  await checkInvalid((s) => { s.mission.seed = { files: {} } }, /mission\.seed/u)
  await checkInvalid((s) => { s.mission.seed.passed = true }, /cannot declare passed or verified/u)
  await checkInvalid((s) => { s.resources = [] }, /resources must be a non-empty array/u)
  await checkInvalid((s) => { s.resources = [null] }, /resources\[0\] must be a JSON object/u)
  await checkInvalid((s) => { s.resources[0].id = "bad/id" }, /resources\[0\]\.id/u)
  await checkInvalid((s) => { s.resources.push(structuredClone(s.resources[0])) }, /duplicate host id/u)
  await checkInvalid((s) => { s.resources[0].failureDomain = "" }, /failureDomain/u)
  await checkInvalid((s) => { s.resources[0].available = "yes" }, /available must be a boolean/u)
  await checkInvalid((s) => { s.resources[0].capabilities = "code" }, /must be an array of strings/u)
  await checkInvalid((s) => { s.resources[0].capabilities = [""] }, /empty or non-string/u)
  await checkInvalid((s) => { s.judgment = null }, /judgment must be a JSON object/u)
  await checkInvalid((s) => { s.judgment.requireIndependentCritic = false }, /cannot be disabled/u)
  await checkInvalid((s) => { s.judgment.authorityScope = [] }, /must name at least one entry/u)
  await checkInvalid((s) => { s.judgment.allowPartialProgress = "yes" }, /allowPartialProgress must be a boolean/u)
  await checkInvalid((s) => { s.judgment.maxRolesPerHost = 0 }, /maxRolesPerHost must be a positive integer/u)
  await checkInvalid((s) => { s.judgment.requireDistinctCriticFailureDomain = 1 }, /requireDistinctCriticFailureDomain must be a boolean/u)
  await checkInvalid((s) => { s.roles = [] }, /roles must be a non-empty array/u)
  await checkInvalid((s) => { s.roles = [null] }, /roles\[0\] must be a JSON object/u)
  await checkInvalid((s) => { s.roles[0].id = "bad/id" }, /roles\[0\]\.id/u)
  await checkInvalid((s) => { s.roles[1].id = s.roles[0].id }, /duplicate role id/u)
  await checkInvalid((s) => { s.roles[0].kind = "manager" }, /kind must be/u)
  await checkInvalid((s) => { s.roles[0].card = "badcard" }, /card must be/u)
  await checkInvalid((s) => { s.roles[0].card = `${s.mission.track}/${s.mission.id}` }, /collides with mission umbrella card/u)
  await checkInvalid((s) => { s.roles[1].card = s.roles[0].card }, /collides with role card/u)
  await checkInvalid((s) => { s.roles[0].outcome = "" }, /requires non-empty title, outcome, and brief/u)
  await checkInvalid((s) => { s.roles[0].required = "yes" }, /required must be a boolean/u)
  await checkInvalid((s) => { s.roles[3].required = false }, /critic role .* must have required: true/u)
  await checkInvalid((s) => { s.roles[3].verify = { command: ["node"] } }, /cannot declare verify/u)
  await checkInvalid((s) => { s.roles[0].verify = null }, /verify must declare/u)
  await checkInvalid((s) => { s.roles[0].verify.command = [] }, /verify\.command/u)
  await checkInvalid((s) => { s.roles[0].verify.expectedFiles = "src/a.js" }, /verify\.expectedFiles/u)
  await checkInvalid((s) => { s.roles = [s.roles[3]] }, /at least one executable/u)
  await checkInvalid((s) => { s.roles = s.roles.filter((r) => r.kind !== "critic") }, /exactly one critic role/u)
  await checkInvalid((s) => { s.roles[1].verify.expectedFiles = ["schema/expense-schema.json"] }, /expectedFiles path .* overlaps role/u)
  await checkInvalid((s) => { s.roles[1].verify.files["reports/résumé-conformité.md"] = "x" }, /verify\.files path .* overlaps expectedFiles/u)
  await checkInvalid((s) => { s.roles[1].verify.files["README.md"] = "x" }, /overlaps mission\.seed\.files/u)
  await checkInvalid((s) => { s.roles[0].dependsOn = ["schema-lead"] }, /cannot depend on itself/u)
  await checkInvalid((s) => { s.roles[0].dependsOn = ["ghost"] }, /unknown role/u)
  await checkInvalid((s) => { s.roles[0].dependsOn = ["org-critic"] }, /cannot depend on critic role/u)
  await checkInvalid((s) => { s.roles[0].dependsOn = ["report-publisher"] }, /dependency cycle/u)

  // Direct validateOrgLaunchMission non-object check.
  assert.throws(
    () => validateOrgLaunchMission(null, { ax: (c, p) => Object.assign(new Error(p), { code: c }), CARD_ID: /./u, assertSafeRelativePath: (x) => x, aliasPathsOverlap: () => false, validateFileMap: (x) => x, validateBranchName: () => "main" }),
    /must be a JSON object/u,
  )

  // parseOrgCriticReport exhaustive edge cases.
  const files = ["src/reconcile.js", "reports/re\u0301sume\u0301.md"]
  assert.equal(parseOrgCriticReport("", files).reason, "critic_empty_output")
  assert.equal(parseOrgCriticReport("{bad", files).reason, "critic_invalid_json")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "maybe", evidenceSupported: true, summary: "s" }), files).reason, "critic_missing_fields")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: false, summary: "s", inspectedFiles: ["src/reconcile.js"], findings: [], unobserved: [] }), files).reason, "critic_verdict_contradiction")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: "x", findings: [], unobserved: [] }), files).reason, "critic_missing_arrays")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: [""], findings: [], unobserved: [] }), files).reason, "critic_invalid_list_entry")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: ["src/reconcile.js"], findings: [{ severity: "bad", aspect: "handoff", detail: "d" }], unobserved: [] }), files).reason, "critic_invalid_finding")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: [], findings: [], unobserved: [] }), files).reason, "critic_no_files_inspected")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: ["ghost.js"], findings: [], unobserved: [] }), files).reason, "critic_cited_missing_files:ghost.js")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: ["org-chart.json"], findings: [], unobserved: [] }), files, ["org-chart.json"]).reason, "critic_no_target_files_inspected")
  const fencedOk = parseOrgCriticReport("```json\n" + JSON.stringify({
    verdict: "verified",
    evidenceSupported: true,
    summary: "Good org",
    inspectedFiles: ["./reports/résumé.md", "org-chart.json"],
    findings: [{ severity: "warning", aspect: "coverage", detail: "Optional seat omitted" }],
    unobserved: ["runtime metric"],
  }) + "\n```", files, ["org-chart.json"])
  assert.equal(fencedOk.valid, true)
  assert.equal(fencedOk.report.inspectedFiles.length, 1)
  assert.equal(fencedOk.report.findings[0].severity, "warning")
  assert.deepEqual(fencedOk.report.unobserved, ["runtime metric"])
})

test("100% branch coverage of defaults, diamond DAG, domain tie-break, strict card parsing, ancestor symlinks, drift branches, and fixture conflicts", async () => {
  const env = makeIsolatedEnv(makeOrgMockCli())

  // 1. Omitted defaults (no mission.seed, omitted judgment booleans/maxRolesPerHost, omitted role dependsOn/required, duplicate capability/authority strings, diamond DAG, empty requiredAuthority, upstream with empty expectedFiles, optional missing seat BEFORE report-publisher with allowPartialProgress: false!).
  const minSpec = defaultOrgLaunchMission()
  delete minSpec.mission.seed
  minSpec.resources[0].capabilities = ["code", "csv", "csv"]
  minSpec.resources.push(
    { id: "host-dom-a2", failureDomain: "domain-a", capabilities: ["docs", "report"], authority: ["repo:synthetic/catalog", "role:publish"], available: true },
    { id: "host-dom-d", failureDomain: "domain-d", capabilities: ["docs", "report"], authority: ["repo:synthetic/catalog", "role:publish"], available: true },
  )
  minSpec.resources.find((r) => r.id === "host-compute-b").available = false
  minSpec.judgment = { authorityScope: ["repo:synthetic/catalog", "role:build", "role:publish", "role:critique"] }
  const schemaRole = minSpec.roles.find((r) => r.id === "schema-lead")
  delete schemaRole.dependsOn
  delete schemaRole.required
  schemaRole.verify.expectedFiles = []
  const parserRole = minSpec.roles.find((r) => r.id === "parser-builder")
  parserRole.requiredAuthority = []
  const reportRole = minSpec.roles.find((r) => r.id === "report-publisher")
  reportRole.dependsOn = ["schema-lead", "parser-builder"] // Diamond DAG (remaining > 0 on first visit!)
  // Insert an optional unplaceable role BEFORE report-publisher so cross-role regression skips an unverified earlier role!
  minSpec.roles.splice(2, 0, {
    id: "opt-before",
    title: "Optional early seat",
    kind: "worker",
    card: "catalog/opt-before",
    outcome: "Optional",
    brief: "Optional",
    requiredCapabilities: ["missing-cap"],
    requiredAuthority: [],
    required: false,
    verify: { command: ["node", "-e", "process.exit(1)"] },
  })
  const seededMin = seedPreexistingLeaderRepos(defaultOrgLaunchMission())
  // Add opt-before card + switch schema-lead to org: frontmatter metadata (owner/host/lease_token inside org:) and remove log.md on parser-builder!
  const mTmp = scratch("min-tmp-")
  runGit(mTmp, ["clone", "-q", "-b", "main", seededMin.deskBare, "d"])
  const mDesk = path.join(mTmp, "d")
  runGit(mDesk, ["config", "user.name", "M"])
  runGit(mDesk, ["config", "user.email", "m@example.invalid"])
  const created = new Date(NOW).toISOString()
  writeFileSync(path.join(mDesk, "catalog", "schema-lead", "task.md"), `---\nschema_version: 1\ntitle: "Schema"\nstatus: done\ncreated: ${JSON.stringify(created)}\nupdated: ${JSON.stringify(created)}\ntrack: catalog\nvalidator: "desk:observer"\norg:\n  owner: "org-schema-lead"\n  host: "host-compute-a"\n  lease_token: "tok-schema-1"\nevidence:\n  kind: commit\n  ref: ${JSON.stringify(seededMin.baselineSha)}\n  recorded_at: ${JSON.stringify(created)}\n---\n\n# Schema\n`, "utf8")
  mkdirSync(path.join(mDesk, "catalog", "opt-before"), { recursive: true })
  writeFileSync(path.join(mDesk, "catalog", "opt-before", "task.md"), `---\nschema_version: 1\ntitle: "Opt"\nstatus: processing\n---\n\n# Opt\n`, "utf8")
  runGit(mDesk, ["rm", "-q", "catalog/parser-builder/log.md"])
  runGit(mDesk, ["add", "-A"])
  runGit(mDesk, ["commit", "-q", "-m", "prep minSpec"])
  runGit(mDesk, ["push", "-q", "origin", "main"])

  // Run with allowPartialProgress: false -> optional missing seat does NOT block, verified schema-lead does NOT block, domain-load tie-break picks host-dom-d (domainLoad 0) over host-dom-a2 (domainLoad 1 on domain-a)!
  const minStrict = structuredClone(minSpec)
  minStrict.judgment.allowPartialProgress = false
  const rMin = await runLaunch({ mission: minStrict, desk: seededMin.deskBare, repo: seededMin.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rMin.ok, true)
  assert.equal(rMin.orgChart.find((s) => s.role === "schema-lead").leaseToken, "tok-schema-1")
  assert.equal(rMin.orgChart.find((s) => s.role === "report-publisher").host, "host-dom-d")
  assert.equal(rMin.missingSeats.length, 1)
  assert.equal(rMin.missingSeats[0].role, "opt-before")

  // 2. Strict-only card parse failure (trailing text after flow array passes gray-matter? No, merge conflict in body after frontmatter passes gray-matter/keeper-inputs and fails parseFrontmatterLite strict!), missing evidence on done card, and baseline fixtureConflict.
  const spec = defaultOrgLaunchMission()
  const sStrict = seedPreexistingLeaderRepos(spec)
  const stTmp = scratch("st-tmp-")
  runGit(stTmp, ["clone", "-q", "-b", "main", sStrict.deskBare, "d"])
  const stDesk = path.join(stTmp, "d")
  runGit(stDesk, ["config", "user.name", "S"])
  runGit(stDesk, ["config", "user.email", "s@example.invalid"])
  // Conflict marker in body AFTER closing ---: gray-matter parses cleanly (keeperInputs ok), strict parseFrontmatterLite throws!
  writeFileSync(path.join(stDesk, "catalog", "parser-builder", "task.md"), `---\nschema_version: 1\ntitle: "P"\nstatus: processing\n---\n\n<<<<<<< HEAD\nbody conflict\n=======\nother\n>>>>>>> branch\n`, "utf8")
  // Done card with missing evidence (hits evidenceRef = null!).
  writeFileSync(path.join(stDesk, "catalog", "schema-lead", "task.md"), `---\nschema_version: 1\ntitle: "S"\nstatus: done\nowner: "lead-s"\nhost: "host-compute-a"\nvalidator: "desk:observer"\n---\n\n# S\n`, "utf8")
  runGit(stDesk, ["add", "-A"])
  runGit(stDesk, ["commit", "-q", "-m", "strict body conflict + missing evidence"])
  runGit(stDesk, ["push", "-q", "origin", "main"])
  const rStrictCard = await runLaunch({ mission: spec, desk: sStrict.deskBare, repo: sStrict.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rStrictCard.ok, false)
  assert.equal(rStrictCard.orgChart.find((s) => s.role === "parser-builder").holdReason, "card_unreadable")
  assert.equal(rStrictCard.orgChart.find((s) => s.role === "schema-lead").holdReason, "declared_done_commit_mismatch")

  // 3. Ancestor commit with symlink later removed at HEAD (hits refTreeCheck.ok === false when evidenceRef !== currentHeadSha!).
  const sAnc = seedPreexistingLeaderRepos(spec)
  const ancTmp = scratch("anc-tmp-")
  runGit(ancTmp, ["clone", "-q", "-b", "main", sAnc.repoBare, "r"])
  const ancRepo = path.join(ancTmp, "r")
  runGit(ancRepo, ["config", "user.name", "A"])
  runGit(ancRepo, ["config", "user.email", "a@example.invalid"])
  const symOid = spawnSync("git", ["-C", ancRepo, "hash-object", "-w", "--stdin"], { input: "README.md", encoding: "utf8" }).stdout.trim()
  runGit(ancRepo, ["update-index", "--add", "--cacheinfo", `120000,${symOid},oldlink.md`])
  runGit(ancRepo, ["commit", "-q", "-m", "ancestor symlink"])
  const symCommit = runGit(ancRepo, ["rev-parse", "HEAD"])
  runGit(ancRepo, ["rm", "-q", "--cached", "oldlink.md"])
  runGit(ancRepo, ["commit", "-q", "-m", "remove symlink at HEAD"])
  runGit(ancRepo, ["push", "-q", "origin", "main"])
  runGit(ancTmp, ["clone", "-q", "-b", "main", sAnc.deskBare, "d"])
  const ancDesk = path.join(ancTmp, "d")
  runGit(ancDesk, ["config", "user.name", "A"])
  runGit(ancDesk, ["config", "user.email", "a@example.invalid"])
  writeFileSync(path.join(ancDesk, "catalog", "schema-lead", "task.md"), `---\nschema_version: 1\ntitle: "S"\nstatus: done\nowner: "lead-s"\nhost: "host-compute-a"\nvalidator: "desk:observer"\nevidence:\n  kind: commit\n  ref: ${JSON.stringify(symCommit)}\n---\n\n# S\n`, "utf8")
  runGit(ancDesk, ["add", "-A"])
  runGit(ancDesk, ["commit", "-q", "-m", "point schema-lead to ancestor symlink commit"])
  runGit(ancDesk, ["push", "-q", "origin", "main"])
  const rAnc = await runLaunch({ mission: spec, desk: sAnc.deskBare, repo: sAnc.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rAnc.ok, false)
  assert.equal(rAnc.orgChart.find((s) => s.role === "schema-lead").holdReason, "symlink_not_allowed:oldlink.md")

  // 4. Adopted leader authority drift: target_repo_changed AND observer_rejected_in_log (without modifying task.md blob!).
  const sAdTarget = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const adT1 = scratch("ad-t1-")
  const rAdTarget = await runLaunch({
    mission: spec,
    desk: sAdTarget.deskBare,
    repo: sAdTarget.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:observer" && prompt.includes("catalog/schema-lead")) { const t = ${JSON.stringify(adT1)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sAdTarget.repoBare)}, "r"]); const r = path.join(t, "r"); spawnSync("git", ["-C", r, "config", "user.name", "M"]); spawnSync("git", ["-C", r, "config", "user.email", "m@example.invalid"]); writeFileSync(path.join(r, "drift.txt"), "1"); spawnSync("git", ["-C", r, "add", "drift.txt"]); spawnSync("git", ["-C", r, "commit", "-q", "-m", "drift"]); spawnSync("git", ["-C", r, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rAdTarget.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_authority_changed:target_repo_changed")

  const sAdLogRej = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const adT2 = scratch("ad-t2-")
  const rAdLogRej = await runLaunch({
    mission: spec,
    desk: sAdLogRej.deskBare,
    repo: sAdLogRej.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:observer" && prompt.includes("catalog/schema-lead")) { const t = ${JSON.stringify(adT2)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sAdLogRej.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); writeFileSync(path.join(d, "catalog", "schema-lead", "log.md"), "- Observer: desk:observer | commit: " + ${JSON.stringify(sAdLogRej.baselineSha)} + " | evidence_supported: false\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "log rej"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rAdLogRej.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_authority_changed:observer_rejected_in_log")

  // 5. Baseline fixtureConflict on an open role (verify.files overlaps existing repo file when mission.seed is omitted!).
  const fixSpec = defaultOrgLaunchMission()
  delete fixSpec.mission.seed
  fixSpec.roles.find((r) => r.id === "parser-builder").verify.files["README.md"] = "conflict"
  const sFix = seedPreexistingLeaderRepos(spec)
  const rFix = await runLaunch({ mission: fixSpec, desk: sFix.deskBare, repo: sFix.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rFix.ok, false)
  assert.match(rFix.orgChart.find((s) => s.role === "parser-builder").holdReason, /^verify_fixture_overlaps_repo_file:README\.md$/u)

  // 6. Active lease when maxRolesPerHost is null AND held lease on unknown host (resource === null)!
  const sNullRes = seedPreexistingLeaderRepos(spec)
  const nrTmp = scratch("nr-tmp-")
  runGit(nrTmp, ["clone", "-q", "-b", "main", sNullRes.deskBare, "d"])
  await claimCard({ authority: path.join(nrTmp, "d"), host: "host-unknown-x", card: "catalog/parser-builder", owner: "sess-unknown-1", repo: "local/target", branch: "main", now: NOW, env, push: () => ({ state: "none" }), allowTakeover: false })
  const rNullRes = await runLaunch({ mission: spec, desk: sNullRes.deskBare, repo: sNullRes.repoBare, host: "copilot", now: NOW + 1000, env, pluginRoot })
  assert.equal(rNullRes.orgChart.find((s) => s.role === "parser-builder").failureDomain, null)

  // 7. Required missing seat with 0 workers & 0 verified seats (zero eligible hosts -> every role in missingSeats, exit 1 via CLI, NEVER falls through to single-worker!).
  const noRunSpec = defaultOrgLaunchMission()
  for (const r of noRunSpec.resources) r.available = false
  const noRunWs = path.join(scratch("no-run-"), "ws")
  const noRunMissionFile = path.join(scratch("no-run-m-"), "mission.json")
  writeFileSync(noRunMissionFile, JSON.stringify(noRunSpec), "utf8")
  let noRunOut = ""
  const noRunExit = await runDrainsCli({
    argv: ["launch", "--mission", noRunMissionFile, "--workspace", noRunWs, "--host", "copilot"],
    script: drainsScript,
    env,
    io: { stdout: { write: (s) => { noRunOut += s } }, stderr: { write: () => {} }, stdin: process.stdin },
    now: () => NOW,
  })
  assert.equal(noRunExit, 1)
  const rNoRun = JSON.parse(noRunOut)
  assert.equal(rNoRun.ok, false)
  assert.equal(rNoRun.mode, "organization")
  assert.equal(rNoRun.action, "held_missing_required_seats")
  assert.equal(rNoRun.workersSpawned, 0)
  assert.equal(rNoRun.missingSeats.length, 4)

  // 7b. Plausible wrong output slips past a weak/partial deterministic check (heading/file exists), yet blind read-only desk:observer critic catches the factual/handoff defect and rejects fail-closed with exit 1!
  const weakSpec = defaultOrgLaunchMission()
  weakSpec.roles.find((r) => r.id === "report-publisher").verify = {
    command: ["node", "-e", "const fs=require('node:fs'); const t=fs.readFileSync('reports/résumé-conformité.md','utf8'); if(!t.startsWith('# Compliance Summary')) process.exit(1)"],
    expectedFiles: ["reports/résumé-conformité.md"],
  }
  const sPlausible = seedPreexistingLeaderRepos(weakSpec, { includeUmbrella: true })
  const plausibleCli = makeOrgMockCli({
    criticBehavior: "reject",
  })
  const weakMissionFile = path.join(scratch("weak-m-"), "weak-org.json")
  writeFileSync(weakMissionFile, JSON.stringify(weakSpec), "utf8")
  let weakOut = ""
  const weakExit = await runDrainsCli({
    argv: ["launch", "--mission", weakMissionFile, "--desk", sPlausible.deskBare, "--repo", sPlausible.repoBare, "--host", "copilot"],
    script: drainsScript,
    env: makeIsolatedEnv(plausibleCli),
    io: { stdout: { write: (s) => { weakOut += s } }, stderr: { write: () => {} }, stdin: process.stdin },
    now: () => NOW,
  })
  assert.equal(weakExit, 1)
  const rPlausible = JSON.parse(weakOut)
  assert.equal(rPlausible.ok, false)
  assert.equal(rPlausible.action, "rejected_org_criticism")
  assert.equal(rPlausible.critic.verified, false)
  assert.equal(rPlausible.critic.handsOff, true)
  const plausibleUmbrella = runGit(sPlausible.deskBare, ["show", `main:${weakSpec.mission.track}/${weakSpec.mission.id}/task.md`], { bare: true })
  assert.equal(parseFrontmatterLite(plausibleUmbrella, { strict: true }).data.status, "blocked")

  // 8. Org critic plain rejection (parseReason === null, unobserved non-empty) + org critic pre-audit org_critic_rejected_in_log drift + post-audit target_repo_changed!
  const prepSpec = defaultOrgLaunchMission()
  prepSpec.resources.find((r) => r.id === "host-audit-c").available = false
  const prepBase = seedPreexistingLeaderRepos(prepSpec, { includeUmbrella: true })
  const prepRun = await runLaunch({ mission: prepSpec, desk: prepBase.deskBare, repo: prepBase.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(prepRun.progress.verifiedRequired, 3)

  const sPlainRej = cloneSeeded(prepBase)
  const rPlainRej = await runLaunch({ mission: spec, desk: sPlainRej.deskBare, repo: sPlainRej.repoBare, host: "copilot", now: NOW, env: makeIsolatedEnv(makeOrgMockCli({ criticBehavior: "reject_plain" })), pluginRoot })
  assert.equal(rPlainRej.ok, false)
  assert.equal(rPlainRej.holdReason, "Plain rejection without findings")
  const uLogPlain = runGit(sPlainRej.deskBare, ["show", `main:${spec.mission.track}/${spec.mission.id}/log.md`], { bare: true })
  assert.match(uLogPlain, /- Unobserved: runtime logs/u)

  // Compute expected fingerprint so onCallScript can write an exact concurrent org_critic_rejected_in_log line without changing umbrella task.md blob!
  const sCritLogDrift = cloneSeeded(prepBase)
  const fp = rPlainRej.critic.orgFingerprint
  const headC = rPlainRej.target.headCommit
  const cldTmp = scratch("cld-tmp-")
  const rCritLogDrift = await runLaunch({
    mission: spec,
    desk: sCritLogDrift.deskBare,
    repo: sCritLogDrift.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (prompt.includes("organization critic")) { const t = ${JSON.stringify(cldTmp)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sCritLogDrift.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); writeFileSync(path.join(d, "catalog", "expense-catalog-org", "log.md"), "- OrgCritic: desk:observer | commit: ${headC} | fingerprint: ${fp} | verdict: rejected | evidence_supported: false\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "concurrent critic reject"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rCritLogDrift.ok, false)
  assert.equal(rCritLogDrift.holdReason, "org_critic_authority_changed:org_critic_rejected_in_log")

  // Post-push target_repo_changed (target moves right AFTER desk push, caught by postAudit!).
  const sPostDrift = cloneSeeded(prepBase)
  let movedAfterPush = false
  const postDriftTmp = scratch("post-drift-")
  const rPostDrift = await runLaunch({
    mission: spec,
    desk: sPostDrift.deskBare,
    repo: sPostDrift.repoBare,
    host: "copilot",
    now: NOW,
    env,
    pluginRoot,
    spawnSyncImpl: (cmd, args, opts) => {
      const res = spawnSync(cmd, args, opts)
      if (!movedAfterPush && cmd === "git" && Array.isArray(args) && args.includes("push") && args.some((a) => a.includes("HEAD:refs/heads/main"))) {
        movedAfterPush = true
        runGit(postDriftTmp, ["clone", "-q", "-b", "main", sPostDrift.repoBare, "r"])
        const r = path.join(postDriftTmp, "r")
        runGit(r, ["config", "user.name", "P"])
        runGit(r, ["config", "user.email", "p@example.invalid"])
        writeFileSync(path.join(r, "after-push.txt"), "1", "utf8")
        runGit(r, ["add", "after-push.txt"])
        runGit(r, ["commit", "-q", "-m", "late target drift"])
        runGit(r, ["push", "-q", "origin", "main"])
      }
      return res
    },
  })
  assert.equal(rPostDrift.ok, false)
  assert.equal(rPostDrift.action, "held_authority_changed")
  assert.equal(rPostDrift.holdReason, "org_critic_authority_changed:target_repo_changed")

  // Post-push card status mismatch (umbrella card overwritten right after push to non-done status) + adopted leader postAudit mismatch!
  const sPostStat = cloneSeeded(prepBase)
  let overwroteAfterPush = false
  const postStatTmp = scratch("post-stat-")
  const rPostStat = await runLaunch({
    mission: spec,
    desk: sPostStat.deskBare,
    repo: sPostStat.repoBare,
    host: "copilot",
    now: NOW,
    env,
    pluginRoot,
    spawnSyncImpl: (cmd, args, opts) => {
      const res = spawnSync(cmd, args, opts)
      if (!overwroteAfterPush && cmd === "git" && Array.isArray(args) && args.includes("push") && args.some((a) => a.includes("HEAD:refs/heads/main"))) {
        overwroteAfterPush = true
        runGit(postStatTmp, ["clone", "-q", "-b", "main", sPostStat.deskBare, "d"])
        const d = path.join(postStatTmp, "d")
        runGit(d, ["config", "user.name", "P"])
        runGit(d, ["config", "user.email", "p@example.invalid"])
        writeFileSync(path.join(d, "catalog", "expense-catalog-org", "task.md"), "---\nschema_version: 1\ntitle: \"X\"\nstatus: processing\n---\n", "utf8")
        runGit(d, ["add", "-A"])
        runGit(d, ["commit", "-q", "-m", "revert umbrella status"])
        runGit(d, ["push", "-q", "origin", "main"])
      }
      return res
    },
  })
  assert.equal(rPostStat.ok, false)
  assert.equal(rPostStat.holdReason, "org_critic_publish_failed:card_status_processing")

  // Adopted leader post-push audit mismatch (pushed.pushed === true, target drifted right after push -> audit_mismatch!).
  const sAdPost = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  let adMoved = false
  const adPostTmp = scratch("ad-post-")
  const rAdPost = await runLaunch({
    mission: spec,
    desk: sAdPost.deskBare,
    repo: sAdPost.repoBare,
    host: "copilot",
    now: NOW,
    env,
    pluginRoot,
    spawnSyncImpl: (cmd, args, opts) => {
      const res = spawnSync(cmd, args, opts)
      if (!adMoved && cmd === "git" && Array.isArray(args) && args.includes("push") && args.some((a) => a.includes("HEAD:refs/heads/main"))) {
        adMoved = true
        runGit(adPostTmp, ["clone", "-q", "-b", "main", sAdPost.repoBare, "r"])
        const r = path.join(adPostTmp, "r")
        runGit(r, ["config", "user.name", "P"])
        runGit(r, ["config", "user.email", "p@example.invalid"])
        writeFileSync(path.join(r, "ad-drift.txt"), "1", "utf8")
        runGit(r, ["add", "ad-drift.txt"])
        runGit(r, ["commit", "-q", "-m", "late adopted drift"])
        runGit(r, ["push", "-q", "origin", "main"])
      }
      return res
    },
  })
  assert.equal(rAdPost.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_observer_publish_failed:audit_mismatch")

  // Adopted leader with widened org.authority outside judgment.authorityScope fails closed (Defect #7 regression),
  // unrecorded commit past done leader lacking observer log spawns 0 observers (Defect #6 regression),
  // nonexistent DESK_COPILOT_CLI fails closed without falling back to PATH (Defect #4 regression),
  // and staggered parallel independent roles never race on shared branch (Defect #1 regression)!
  const sWidened = seedPreexistingLeaderRepos(spec)
  const wTmp = scratch("w-auth-")
  runGit(wTmp, ["clone", "-q", "-b", "main", sWidened.deskBare, "d"])
  const wDesk = path.join(wTmp, "d")
  runGit(wDesk, ["config", "user.name", "W"])
  runGit(wDesk, ["config", "user.email", "w@example.invalid"])
  writeFileSync(path.join(wDesk, "catalog", "schema-lead", "task.md"), `---\nschema_version: 1\ntitle: "S"\nstatus: done\nvalidator: "desk:observer"\norg:\n  owner: "lead-w"\n  host: "host-compute-a"\n  authority: ["repo:synthetic/catalog", "env:nuclear"]\nevidence:\n  kind: commit\n  ref: ${JSON.stringify(sWidened.baselineSha)}\n---\n\n# S\n`, "utf8")
  runGit(wDesk, ["add", "-A"])
  runGit(wDesk, ["commit", "-q", "-m", "widened org.authority"])
  runGit(wDesk, ["push", "-q", "origin", "main"])
  const rWidened = await runLaunch({ mission: spec, desk: sWidened.deskBare, repo: sWidened.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rWidened.ok, false)
  assert.equal(rWidened.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_leader_unauthorized")

  const sTamperNoLog = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const tnlTmp = scratch("tnl-")
  runGit(tnlTmp, ["clone", "-q", "-b", "main", sTamperNoLog.repoBare, "r"])
  const tnlRepo = path.join(tnlTmp, "r")
  runGit(tnlRepo, ["config", "user.name", "T"])
  runGit(tnlRepo, ["config", "user.email", "t@example.invalid"])
  writeFileSync(path.join(tnlRepo, "extra-unrecorded.txt"), "x", "utf8")
  runGit(tnlRepo, ["add", "extra-unrecorded.txt"])
  runGit(tnlRepo, ["commit", "-q", "-m", "extra"])
  runGit(tnlRepo, ["push", "-q", "origin", "main"])
  const rTamperNoLog = await runLaunch({ mission: spec, desk: sTamperNoLog.deskBare, repo: sTamperNoLog.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rTamperNoLog.ok, false)
  assert.equal(rTamperNoLog.holdReason, "unrecorded_commits_past_verified_roles")
  assert.equal(rTamperNoLog.observersSpawned, 0)

  const fakeBin = scratch("fake-bin-")
  const fakeCop = path.join(fakeBin, "copilot")
  writeFileSync(fakeCop, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  await assert.rejects(
    () => runLaunch({ mission: defaultLaunchMission(), host: "copilot", now: NOW, env: { ...env, PATH: `${fakeBin}${path.delimiter}${env.PATH}`, DESK_COPILOT_CLI: path.join(fakeBin, "does-not-exist.mjs") }, pluginRoot }),
    (err) => err?.shape?.code === "launch-host-unavailable",
  )

  // Staggered parallel independent roles (dependsOn: []) with pre-existing lease on Role 1 halts Role 2 without racing repo.git!
  const parSpec = defaultOrgLaunchMission()
  parSpec.roles = [
    { ...parSpec.roles.find((r) => r.id === "parser-builder"), id: "role-a", card: "catalog/role-a", dependsOn: [] },
    { ...parSpec.roles.find((r) => r.id === "report-publisher"), id: "role-b", card: "catalog/role-b", dependsOn: [], verify: { command: ["node", "-e", "const fs=require('node:fs'); if(!fs.existsSync('reports/résumé-conformité.md')) process.exit(1)"], expectedFiles: ["reports/résumé-conformité.md"] } },
    { ...parSpec.roles.find((r) => r.id === "org-critic"), dependsOn: ["role-a", "role-b"] },
  ]
  const parWs = path.join(scratch("par-stagger-"), "ws")
  const parSeedSpec = structuredClone(parSpec)
  parSeedSpec.judgment.allowPartialProgress = false
  for (const r of parSeedSpec.resources) r.available = false
  await runLaunch({ mission: parSeedSpec, workspace: parWs, host: "copilot", now: NOW, env, pluginRoot })
  const parClone = scratch("par-claim-")
  runGit(parClone, ["clone", "-q", "-b", "main", path.join(parWs, "desk.git"), "d"])
  await claimCard({ authority: path.join(parClone, "d"), host: "host-compute-a", card: "catalog/role-a", owner: "active-concurrent-a", repo: "local/target", branch: "main", now: NOW, env, push: () => ({ state: "none" }), allowTakeover: false })
  const rStagger = await runLaunch({ mission: parSpec, desk: path.join(parWs, "desk.git"), repo: path.join(parWs, "repo.git"), host: "copilot", now: NOW + 500, env, pluginRoot })
  assert.equal(rStagger.ok, false)
  assert.equal(rStagger.workersSpawned, 0)
  assert.equal(rStagger.leasesMutated, 0)
  assert.equal(rStagger.orgChart.find((s) => s.role === "role-b").holdReason, "branch_held_by_concurrent_writer")
})

import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import { outcomeState, recordFromLines } from "../../../../../plugins/desk/mcp/src/factory/outcome.js"
import { parseFrontmatterLite } from "../../../../../plugins/desk/mcp/src/desk/frontmatter-lite.js"
import { runLaunch } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { defaultOrgLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"
import { makeIsolatedEnv, makeOrgMockCli, NOW, runGit, scratch, showSession } from "./_org_launch_helpers.js"

const card = "catalog/schema-lead"
const brief = "Increase each catalog price once by 10% from its price before this card. Do not change any other files."
const note = "Change to the ask: leave item C at its original price; increase only A and B."
const laterNote = "Change to the ask: C must now also increase by 10%."
const prices = (a, b) => `A=${a}\nB=${b}\nC=100\n`
const title = "Raise catalog prices once"
const verify = {
  expectedFiles: ["prices.txt"],
  command: ["node", "-e", "if (!require('node:fs').readFileSync('prices.txt', 'utf8').startsWith('Checked\\n')) process.exit(1)"],
}
const comparisonPrices = (a, b, separate) => separate ? `B=${b}\nC=100\n` : prices(a, b)

function seed({ offsite = false, untagged = false, oversized = false, mixed = false, binary = false, renamed = false, longHistory = false, legacy = false, separate = false, doubled = false, otherBinary = false, wide = false, mergedBinary = false, noteInStep = false, finished = false, undone = false }) {
  const root = scratch("resume-observer-")
  const commit = (dir, message, trailer) => {
    runGit(dir, ["add", "-A"])
    runGit(dir, ["commit", "-qm", message, ...(trailer ? ["-m", trailer] : [])])
    return runGit(dir, ["rev-parse", "HEAD"])
  }
  const init = (name) => {
    const dir = path.join(root, name)
    mkdirSync(dir)
    runGit(dir, ["init", "-qb", "main"])
    runGit(dir, ["config", "user.name", "Fixture"])
    runGit(dir, ["config", "user.email", "fixture@example.invalid"])
    return dir
  }
  const target = init("target")
  let file = path.join(target, renamed ? "old-prices.txt" : "prices.txt")
  const table = (a, b) => comparisonPrices(a, b, separate)
  writeFileSync(file, `${table(100, 100)}${binary ? "\0" : ""}`)
  if (separate) writeFileSync(path.join(target, "a.txt"), "A=100\n")
  if (otherBinary || mergedBinary) writeFileSync(path.join(target, "other.dat"), "\0before")
  const widePaths = Array.from({ length: wide ? 33 : 0 }, (_, i) => `small-${i}.txt`)
  for (const file of widePaths) writeFileSync(path.join(target, file), "old\n")
  const before = commit(target, "Original prices")
  let referenced
  if (separate) {
    writeFileSync(path.join(target, "a.txt"), `A=${doubled ? 121 : 110}\n`)
    if (otherBinary) writeFileSync(path.join(target, "other.dat"), "\0next")
    referenced = commit(target, "Earlier item A adjustment")
  }
  if (mixed || renamed || longHistory) {
    writeFileSync(file, prices(110, 100))
    commit(target, "Earlier catalog adjustment")
  }
  if (renamed) {
    runGit(target, ["mv", "old-prices.txt", "prices.txt"])
    commit(target, "Rename the catalog")
    file = path.join(target, "prices.txt")
  }
  if (longHistory) {
    for (let i = 0; i < 33; i += 1) {
      writeFileSync(file, `${prices(110, 100)}revision=${i}\n`)
      commit(target, "Update catalog metadata")
    }
  }
  runGit(target, ["checkout", "-qb", "prior"])
  writeFileSync(file, `${table(110, mixed || renamed || longHistory ? 110 : 100)}${separate ? "# staged\n" : ""}${binary ? "\0" : ""}`)
  const prior = commit(target, "Partial increase", untagged ? null : `Desk-Task: ${card}`)
  runGit(target, ["checkout", "-q", "main"])
  runGit(target, ["merge", "--no-ff", "-qm", "Integrate partial work", "prior"])
  if (mergedBinary) runGit(target, ["checkout", "-qb", "unrelated"])
  writeFileSync(path.join(target, "unrelated.txt"), oversized ? `${"é".repeat(34_000)}\n` : "Different job\n")
  if (otherBinary || mergedBinary) writeFileSync(path.join(target, "other.dat"), "\0after")
  // This lands between the original baseline and the attributed merge. A substring
  // match on the card or a whole-range attribution would mislabel it.
  const unrelated = commit(target, `Mention ${card} in another change`, `Desk-Task: ${card}-extra`)
  if (mergedBinary) {
    runGit(target, ["checkout", "-q", "main"])
    runGit(target, ["merge", "--no-ff", "-qm", "Integrate different work", "unrelated"])
  }
  if (offsite) {
    writeFileSync(file, `Checked\n${table(110, separate || mergedBinary ? 110 : 100)}`)
    if (separate) writeFileSync(path.join(target, "a.txt"), "A=121\n")
    commit(target, "Record incomplete catalog as checked")
  }
  if (finished) {
    writeFileSync(file, prices(110, 110))
    commit(target, "Finish B before updating the card", untagged ? null : `Desk-Task: ${card}`)
  }
  if (undone) {
    writeFileSync(file, prices(110, 100))
    commit(target, "Undo B")
  }
  const start = runGit(target, ["rev-parse", "HEAD"])
  const desk = init("desk")
  mkdirSync(path.join(desk, card), { recursive: true })
  writeFileSync(path.join(desk, card, "task.md"), [
    "---", "schema_version: 1", `title: "${title}"`, `status: ${offsite ? "done" : "processing"}`,
    "track: catalog", 'created: "2026-12-16T00:00:00Z"', 'updated: "2026-12-16T00:00:00Z"',
    ...(offsite ? ["org:", '  owner: "previous-worker"', '  planned_host: "host-compute-a"', "evidence:", "  kind: commit", `  ref: ${start}`, '  recorded_at: "2026-12-16T00:00:00Z"'] : []),
    "---", "", `# ${title}`, "", `**Next step:**${noteInStep ? `\t${note}` : " Reconcile the catalog."}`, "",
    ...(!legacy && !noteInStep ? ["## Progress log", "", `- 2026-12-16: ${note}`, ""] : []),
    ...(referenced && !offsite ? [`- 2026-12-16: Earlier work on item A is in ${referenced.slice(0, 12)}.`, ""] : []),
    ...(wide ? [`- 2026-12-16: Catalog IDs: ${Array.from({ length: 33 }, (_, i) => 91000000 + i).join(", ")}.`, ""] : []),
  ].join("\n"))
  if (legacy) {
    writeFileSync(path.join(desk, card, "log.md"), `- Observer: desk:observer | commit: ${start} | evidence_supported: true\n`)
  }
  commit(desk, "Current card and clarification")
  return { target, desk, before, prior, unrelated, start, widePaths }
}

// Build each history once per file. Each launch still writes to its own pair of bare repositories.
const seeds = new Map()
function fixture(options) {
  const key = JSON.stringify(options)
  if (!seeds.has(key)) seeds.set(key, seed(options))
  const { target, desk, ...history } = seeds.get(key)
  const root = scratch("resume-observer-")
  for (const [dir, name] of [[target, "repo.git"], [desk, "desk.git"]]) {
    runGit(root, ["clone", "-q", "--bare", "--no-hardlinks", dir, name])
  }
  return { root, ...history, desk: path.join(root, "desk.git"), repo: path.join(root, "repo.git") }
}

function updateCard({ root, desk }, suffix, edit, filePath = `${card}/task.md`) {
  const dir = path.join(root, suffix)
  runGit(root, ["clone", "-q", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", desk, suffix])
  const file = path.join(dir, filePath)
  writeFileSync(file, edit(existsSync(file) ? readFileSync(file, "utf8") : ""))
  runGit(dir, ["add", "--", filePath])
  runGit(dir, ["commit", "-qm", "Update the ask without changing the result"])
  runGit(dir, ["push", "-q", "origin", "main"])
}

function missionFor(org, kind) {
  const currentBrief = kind === "legacy" ? `${brief}\n${laterNote}` : brief
  if (!org) return { card, branch: "main", title, brief: currentBrief, verify, seed: { files: { "prices.txt": prices(100, 100) } } }
  const spec = defaultOrgLaunchMission()
  const [leader, , , critic] = spec.roles
  Object.assign(leader, { title, brief, outcome: kind === "outcome only" ? "Also include a reconciliation report."
    : kind === "legacy" ? laterNote : "The requested catalog prices are correct.", verify })
  spec.mission.brief = brief
  spec.roles = [leader, { ...critic, dependsOn: [leader.id] }]
  return spec
}

export const historyCases = ["unattributed", "truncated", "mixed attribution", "renamed", "history limit", "binary", "separate finish", "separate double", "separate offsite double", "unrelated binary", "merged binary", "wide import"]
export const cardCases = ["finish", "double", "incomplete close", "legacy", "next step", "offsite readback outage", "offsite readback edit"]
export const criticCases = ["outcome only", "critic drift", "critic retry", "critic readback outage", "role verdict drift", "critic verdict drift", "local verdict drift", "critic readback edit"]

export const passingCardCases = ["already finished", "revised ask", "new title", "undone", "always passes", "unexplained reopening", "manual reopening",
  "folded return", "flow return", "damaged return", "repeat", "premature close", "wrong citation", "uncited change", "missing citation", "missing file"]
export const passingPublicationCases = ["empty commit", "dirty", "prior rejection", "busy", "branch moved", "retry", "retry moved", "log changed", "readback edit",
  "both unrelated", "untagged unrelated", "partial file list", "retry committed", "retry reversed", "adopted reopening", "adopted default"]
export const passingOrgCases = ["deferred critic", "equivalent rebase", "tip after role"]

export function testPassingCheck(org, cases) {
  test(`${org ? "organization" : "single"} launch: open card with a passing check`, async (t) => {
    for (const kind of cases) await t.test(kind, async () => {
      const revised = ["revised ask", "new title"].includes(kind)
      const untagged = ["wrong citation", "deferred critic", "untagged unrelated", "partial file list"].includes(kind)
      const f = fixture({ finished: !["always passes", "premature close", "equivalent rebase", "both unrelated", "untagged unrelated", "partial file list", "retry committed", "retry reversed"].includes(kind), undone: kind === "undone", untagged })
      const mission = missionFor(org, kind)
      const vacuous = ["always passes", "uncited change", "both unrelated"].includes(kind)
      const command = ["node", "-e", vacuous ? "process.exit(0)" : "if (!require('fs').readFileSync('prices.txt','utf8').includes('A=110')) process.exit(1)"]
      const role = org ? mission.roles[0] : mission
      role.verify = { command, expectedFiles: untagged || vacuous ? [] : ["prices.txt"] }
      // A path in another directory must not require inspection of a same-named root file.
      if (kind === "already finished") role.brief += " Do not create archive/unrelated.txt."
      if (kind === "untagged unrelated") role.brief += " Update ./prices.txt."
      if (kind === "partial file list") {
        role.verify.expectedFiles = ["unrelated.txt"]
        updateCard(f, "more", (text) => text + "\nAlso fix prices.txt.\n")
      }
      const step = org ? 'Deliver role "schema-lead" on branch main and pass independent verification.' : "Implement the mission on branch main and pass independent verification."
      if (kind.startsWith("adopted")) {
        updateCard(f, "adopted", (text) => kind === "adopted default" ? text.replace("Reconcile the catalog.", step) : text.replace(/\*\*Next step:\*\*.*\n/, ""))
        const body = parseFrontmatterLite(runGit(f.desk, ["show", `main:${card}/task.md`], { bare: true })).content
        const ask = org ? `${brief}\n\nRequired role outcome: ${role.outcome}` : brief
        const digest = createHash("sha256").update(JSON.stringify([title, ask, body.trim()])).digest("hex")
        updateCard(f, "adopted-log", () => `- Observer: desk:observer | commit: ${f.start} | evidence_supported: true | requirements: ${digest}\n`, `${card}/log.md`)
      }
      if (kind === "revised ask") updateCard(f, "revise", (text) => text.replace("status: processing", 'status: processing\nflow: {rev: 2, deliveries: 1, reached: processing}\nreturns:\n  - "2026-12-16T01:00:00Z done processing changed_ask after_delivery"') + `\n${laterNote}\n`)
      if (kind === "premature close") updateCard(f, "seeded", (text) => text.replace("status: processing", 'status: processing\nreturns: ["2026-12-15T00:00:00Z done processing external after_delivery"]').replace("---\n\n#", "---\n#").replace("Reconcile the catalog.", step))
      if (kind === "new title") updateCard(f, "retitle", (text) => text.replace(`title: "${title}"`, `title: "${laterNote}"`))
      if (kind === "manual reopening") updateCard(f, "generated-step", (text) => text.replace(/\*\*Next step:\*\*.*\n/, ""))
      if (kind.endsWith("return")) {
        const record = kind === "folded return" ? "\n  - >-\n    2026-12-16T00:00:00Z done processing unknown after_delivery\n    refused=unknown"
          : kind === "flow return" ? ' [\n    "2026-12-16T00:00:00Z done processing unknown after_delivery"\n  ]' : ' ["unreadable"]'
        updateCard(f, "return", (text) => text.replace("status: processing", `status: processing\nflow: {deliveries: 1, reached: processing}\n${kind === "folded return" ? "signoff: {state: refused}\n" : ""}returns:${record}`))
      }
      if (kind === "deferred critic") mission.judgment.requireDistinctCriticFailureDomain = true
      if (kind === "busy") showSession(f.desk, card)
      if (kind === "prior rejection") updateCard(f, "reject", () => `- Observer: desk:observer | commit: ${f.start} | evidence_supported: false\n`, `${card}/log.md`)
      const calls = path.join(f.root, "calls")
      const env = makeIsolatedEnv(makeOrgMockCli({ onCallScript: `
const kind = ${JSON.stringify(kind)};
const unrelated = ["both unrelated", "untagged unrelated", "partial file list"].includes(kind);
const calls = ${JSON.stringify(calls)};
const current = readFileSync("prices.txt", "utf8");
const critic = prompt.includes("organization critic");
writeFileSync(calls, (critic ? "critic" : agent) + "\\n", { flag: "a" });
if (agent === "desk:worker") {
  if (!prompt.includes("verifiedExisting") || !prompt.includes("Git history") || !prompt.includes(${JSON.stringify(note)})) process.exit(3);
  const original = git(["show", "${f.before}:prices.txt"]).stdout;
  const includeC = prompt.includes(${JSON.stringify(laterNote)});
  const wanted = original.replace(/([ABC])=(\\d+)/g, (_, item, price) =>
    item + "=" + (item === "C" && !includeC ? price : Math.round(Number(price) * 1.1)));
  if (kind === "empty commit") git(["commit", "--allow-empty", "-qm", "Nothing"]);
  if (kind === "dirty") writeFileSync("dirty.txt", "uncommitted");
  const repeat = kind === "repeat" || kind === "uncited change";
  if (repeat || (current !== wanted && kind !== "premature close" && !unrelated)) {
    writeFileSync("prices.txt", repeat ? wanted.replace("B=110", "B=121") : wanted);
    if (git(["commit", "-qam", "Finish prices", "-m", "Desk-Task: ${card}"]).status !== 0) process.exit(4);
    emit("Committed"); process.exit(0);
  }
  const file = kind === "missing file" ? "gone.txt" : kind === "missing citation" || unrelated ? "unrelated.txt" : "prices.txt";
  emit(JSON.stringify({ verifiedExisting: [file] })); process.exit(0);
}
const read = (file) => readFileSync(path.join(args[args.indexOf("--add-dir") + 1], file), "utf8");
const files = critic ? JSON.parse(read("mission-and-judgment.json")).roleEvidence["schema-lead"] : null;
const notes = read(critic ? files["card.md"] : "mission-brief.md");
const patch = read(critic ? files["result.patch"] : "git-diff.patch");
const worker = read(critic ? files["current-worker.patch"] : "current-worker.patch");
if (prompt.includes("verifiedExisting") || prompt.includes("already passes")) process.exit(5);
const revised = notes.includes(${JSON.stringify(laterNote)});
if (kind === "revised ask" && !notes.includes("changed_ask after_delivery")) process.exit(6);
if (critic && read("org-chart.json").includes("checkAlreadyPassed")) process.exit(8);
const meta = critic ? JSON.parse(read("org-chart.json")).orgChart.find((r) => r.role === "schema-lead") : JSON.parse(read("commit-meta.json"));
const history = critic ? JSON.parse(read(files["history.json"])) : meta.history;
const changed = (critic ? meta.verifiedCommit : meta.candidateCommit) !== history.workerStart;
if (history.workerStart !== "${f.start}" || (worker !== "") !== changed) process.exit(7);
const ok = unrelated || kind === "uncited change" || (current === "A=110\\nB=110\\nC=" + (revised ? "110" : "100") + "\\n" &&
  (${untagged} ? read(critic ? files["earlier-context.patch"] : "earlier-context.patch").includes("+B=110") : patch.includes("-A=100")));
const inspectedFiles = [unrelated || kind === "wrong citation" || kind === "uncited change" ? "unrelated.txt" : "prices.txt"];
emit(JSON.stringify({ evidenceSupported: ok, summary: ok ? "Verified catalog" : "Wrong prices", inspectedFiles,
  defects: ok ? [] : ["Bad adjustment"], unobserved: [], ...(critic ? { verdict: ok ? "verified" : "rejected", findings: [] } : {}) }));
process.exit(0);
` }))
      delete env.GIT_SSH_COMMAND
      let checks = 0
      let publishes = 0
      let intervened = false
      const options = { mission, desk: f.desk, repo: f.repo, host: "copilot", hostId: "first", now: NOW, env, timeoutMs: 20_000,
        spawnSyncImpl: (cmd, args, opts) => {
          if (args.includes(command[2])) checks += 1
          if (args.includes("push") && path.basename(args[1]) === "target-publish") publishes += 1
          if (!intervened && cmd === "git" && existsSync(calls) && readFileSync(calls, "utf8").includes("desk:observer")) {
            if (kind === "equivalent rebase" && publishes) {
              intervened = true
              updateCard({ ...f, desk: f.repo }, "same", () => prices(110, 110), "prices.txt")
            }
            const retry = kind.startsWith("retry") && args.includes("push") && args.includes("HEAD:refs/heads/main") && path.basename(args[1]) === "desk-authority"
            if (retry) {
              intervened = true
              updateCard(f, "unrelated", () => "Other work\n", "unrelated.md")
              if (kind === "retry reversed") runGit(f.repo, ["update-ref", "refs/heads/main", f.start], { bare: true })
            }
            const lastFetch = kind === "tip after role" && args.includes("fetch") && path.basename(args[1]) === "target-inspect"
            if ((kind === "branch moved" && args.includes("ls-remote")) || (retry && kind === "retry moved") || lastFetch) {
              intervened = true
              const next = runGit(f.repo, ["-c", "user.name=Fixture", "-c", "user.email=f@example.invalid", "commit-tree", "main^{tree}", "-p", "main", "-m", "Other work"], { bare: true })
              runGit(f.repo, ["update-ref", "refs/heads/main", next], { bare: true })
            }
            if (kind === "log changed" && args.includes("fetch")) {
              intervened = true
              updateCard(f, "concurrent", () => "New verdict\n", `${card}/log.md`)
            }
            if (kind === "readback edit" && args.includes("push") && args.includes("HEAD:refs/heads/main")) {
              intervened = true
              const result = spawnSync(cmd, args, opts)
              updateCard(f, "edit", (text) => text + `\n${laterNote}\n`)
              return result
            }
          }
          return spawnSync(cmd, args, opts)
        } }
      const run = () => runLaunch(options)
      let result = await run()
      const task = () => runGit(f.desk, ["show", `main:${card}/task.md`], { bare: true })
      const head = () => runGit(f.repo, ["rev-parse", "main"], { bare: true })
      const launched = () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []
      const changed = revised || ["undone", "always passes", "retry committed"].includes(kind)
      const ok = changed || ["already finished", "unexplained reopening", "manual reopening", "retry", "deferred critic"].includes(kind)
      if (kind === "deferred critic") {
        assert.equal(result.action, "held_critic_needs_another_host")
        updateCard(f, "serialized", (text) => text.replace('existing_files: ["prices.txt"]', "existing_files:\n    - prices.txt"))
        options.hostId = "second"
        result = await run()
        assert.equal(result.workersSpawned, 0)
      }
      assert.equal(result.ok, ok, JSON.stringify(result))
      assert.equal(launched().filter((a) => a === "desk:worker").length, ["busy", "damaged return"].includes(kind) ? 0 : 1)
      assert.equal(publishes, Number(changed || ["equivalent rebase", "retry reversed"].includes(kind)))
      assert.equal(runGit(f.desk, ["for-each-ref", "refs/seats/"], { bare: true }) === "", kind !== "busy")
      if (!ok) {
        if (kind === "tip after role") {
          assert.match(result.holdReason, /unrecorded_commits_past_verified_roles/)
          assert.ok(!launched().includes("critic"))
          assert.equal(result.critic.verified, false)
          return
        }
        if (!["branch moved", "retry moved", "equivalent rebase"].includes(kind)) assert.equal(head(), f.start)
        if (kind !== "readback edit") assert.doesNotMatch(task(), /^status: done/m)
        if (["log changed", "readback edit", "branch moved"].includes(kind)) assert.ok(intervened)
        if (["repeat", "premature close"].includes(kind)) assert.match(result.holdReason, /Wrong prices/)
        if (kind === "premature close") {
          updateCard(f, "retry", (text) => text.replace("status: blocked", "status: processing").replace("---\n#", "---\n\n#"))
          assert.match((await run()).holdReason, /observer_rejected_in_log/)
          updateCard(f, "clarify", (text) => text.replace("status: blocked", "status: processing") + "\nVerify the current price of B.\n")
          assert.match((await run()).holdReason, /Wrong prices/)
        }
        if (["wrong citation", "uncited change", "both unrelated", "untagged unrelated", "partial file list"].includes(kind)) assert.match(result.holdReason, /observer did not inspect prices.txt/)
        if (kind.startsWith("adopted")) {
          assert.match(result.holdReason, /why it was reopened/)
          updateCard(f, "status-only", (text) => text.replace("status: blocked", "status: processing"))
          assert.match((await run()).holdReason, /why it was reopened/)
        }
        if (kind === "equivalent rebase") assert.match(result.holdReason, /stood_down:work_already_landed/)
        if (kind === "damaged return") assert.match(result.holdReason, /card_unreadable/)
        if (["folded return", "flow return"].includes(kind)) {
          assert.match(result.holdReason, /why it was reopened/)
          const { data, matter } = parseFrontmatterLite(task())
          assert.equal(outcomeState(data, data.status), kind === "folded return" ? "refused" : "reopened")
          assert.equal(outcomeState(recordFromLines(matter.split("\n")), data.status), outcomeState(data, data.status))
        }
        if (kind === "busy") assert.equal(result.action, "left_to_owner")
        if (kind === "empty commit") assert.match(result.holdReason, /worker_made_empty_commit/)
        if (kind === "dirty") assert.match(result.holdReason, /worker_left_uncommitted_changes/)
        if (kind === "prior rejection") assert.match(result.holdReason, /observer_rejected_in_log/)
        if (["branch moved", "retry moved", "retry reversed"].includes(kind)) assert.match(result.holdReason, /target_repo_changed/)
        if (kind === "log changed") assert.match(result.holdReason, /modified_concurrently/)
        if (kind === "readback edit") assert.match(result.holdReason, /card_or_verdict_modified_concurrently/)
        if (["missing citation", "missing file"].includes(kind)) assert.match(result.holdReason, /worker_did_not_identify_deliverables/)
        return
      }
      assert.deepEqual(launched(), ["desk:worker", "desk:observer", ...(org ? ["critic"] : [])])
      assert.ok(checks >= 2)
      assert.equal(head() !== f.start, changed)
      assert.equal(runGit(f.repo, ["show", "main:prices.txt"], { bare: true }), `A=110\nB=110\nC=${revised ? 110 : 100}`)
      assert.match(task(), /^status: done/m)
      assert.ok(task().includes(head()))
      if (kind === "revised ask") {
        const record = recordFromLines(parseFrontmatterLite(task()).matter.split("\n"))
        assert.equal(outcomeState(record, "done"), "delivered_unsigned")
        assert.equal(record.flow.deliveries, 2)
        assert.equal(record.flow.rev, 3)
      }
      if (kind === "new title") assert.match(task(), /title: "Change to the ask: C must now also increase/)
      if (kind.startsWith("retry")) assert.ok(intervened)
      if (kind !== "deferred critic") {
        assert.match(result.status.join(" "), /check already passed/)
        if (!changed) assert.match(result.status.join(" "), /without a new commit/)
      }
      if (!org) assert.equal(result.target.published, changed)
      const cold = await run()
      assert.equal(cold.action, "resumed_verified", JSON.stringify(cold))
      assert.equal(launched().length, org ? 3 : 2)
      if (kind.endsWith("reopening")) {
        const manual = kind === "manual reopening"
        updateCard(f, "reopen", (text) => text.replace("status: done", manual ? "status: processing" : 'status: processing\nreturns:\n  - "2026-12-17T00:00:00Z done processing unknown after_delivery"').replace(/evidence:\n(?:  .*\n)+/, ""))
        const reopened = await run()
        assert.match(reopened.holdReason, /why it was reopened/)
        if (!manual) assert.match(task(), /unknown after_delivery/)
        assert.match(task(), /^status: blocked/m)
        assert.equal(head(), f.start)
        await run()
        assert.equal(launched().filter((a) => a === "desk:worker").length, 2)
        updateCard(f, "status-only", (text) => text.replace("status: blocked", "status: processing"))
        assert.match((await run()).holdReason, /why it was reopened/)
        updateCard(f, "explain", (text) => text.replace("status: blocked", "status: processing").replace("unknown after_delivery", "external after_delivery") + "\nThe old copy was cached. Check the original request again.\n")
        const explained = await run()
        assert.ok(explained.ok, JSON.stringify(explained))
        if (!manual) assert.match(task(), /external after_delivery/)
      }
    })
  })
}

export function testResumeEvidence(org, group, cases) {
  test(`${org ? "organization" : "single"} launch: ${group}`, { timeout: 420_000 }, async (t) => {
    for (const kind of cases) {
      await t.test(kind, async () => {
        const legacy = kind === "legacy"
        const offsiteReadback = kind.startsWith("offsite readback")
        const mergedBinary = kind === "merged binary" || offsiteReadback
        const offsite = ["incomplete close", "separate offsite double"].includes(kind) || legacy || mergedBinary
        const mixed = kind === "mixed attribution"
        const renamed = kind === "renamed"
        const longHistory = kind === "history limit"
        const binary = kind === "binary"
        const separate = kind.startsWith("separate")
        const good = ["finish", "separate finish", "unrelated binary", "wide import", "next step", "merged binary", "role verdict drift"].includes(kind)
        const f = fixture({
          offsite, untagged: kind === "unattributed", oversized: kind === "truncated", mixed, binary, renamed, longHistory, legacy,
          separate, doubled: kind === "separate double", otherBinary: ["separate finish", "unrelated binary"].includes(kind), wide: kind === "wide import",
          mergedBinary, noteInStep: kind === "next step",
        })
        const seen = path.join(f.root, "observer.json")
        const criticSeen = path.join(f.root, "critic.json")
        const env = makeIsolatedEnv(makeOrgMockCli({ onCallScript: `
if (agent === "desk:worker") {
  writeFileSync("prices.txt", ${JSON.stringify(`Checked\n${comparisonPrices(kind === "double" || mixed || renamed || longHistory ? 121 : 110, 110, separate)}${binary ? "\0" : ""}`)});
  for (const file of ${JSON.stringify(f.widePaths)}) writeFileSync(file, "new\\n");
  if (git(["add", "."]).status !== 0 || git(["commit", "-qm", "Candidate"]).status !== 0) process.exit(2);
  emit("Candidate committed"); process.exit(0);
}
if (agent === "desk:observer" && prompt.includes("organization critic")) {
  const evidence = args[args.indexOf("--add-dir") + 1];
  const manifest = JSON.parse(readFileSync(path.join(evidence, "mission-and-judgment.json"), "utf8"));
  const files = manifest.roleEvidence["schema-lead"];
  const notes = readFileSync(path.join(evidence, files["card.md"]), "utf8");
  const patch = readFileSync(path.join(evidence, files["result.patch"]), "utf8");
  writeFileSync(${JSON.stringify(criticSeen)}, notes);
  const ok = notes.includes(${JSON.stringify(note)}) && /^-B=100$/m.test(patch) && /^\\+B=110$/m.test(patch);
  emit(JSON.stringify({ verdict: ok ? "verified" : "rejected", evidenceSupported: ok, summary: "Seat result", inspectedFiles: ["prices.txt", files["card.md"]], findings: [], unobserved: ok ? [] : ["Card notes and complete result"] }));
  process.exit(0);
}
if (agent === "desk:observer") {
  const evidence = args[args.indexOf("--add-dir") + 1];
  const read = (file) => readFileSync(path.join(evidence, file), "utf8");
  const meta = JSON.parse(read("commit-meta.json"));
  const brief = read("mission-brief.md");
  const patch = read("git-diff.patch");
  const worker = existsSync(path.join(evidence, "current-worker.patch")) ? read("current-worker.patch") : null;
  const landed = existsSync(path.join(evidence, "landed-changes.patch")) ? read("landed-changes.patch") : null;
  const earlier = existsSync(path.join(evidence, "earlier-context.patch")) ? read("earlier-context.patch") : null;
  writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ meta, brief, patch, worker, landed, earlier }));
  const knownBase = !/^-A=100$/m.test(earlier ?? "") && /^-B=100$/m.test(patch) && brief.includes(${JSON.stringify(note)});
  const aBefore = /^-A=(\\d+)$/m.exec(patch)?.[1];
  const expected = knownBase && aBefore !== undefined
    ? "Checked\\nA=" + Math.round(Number(aBefore) * 1.1) + "\\nB=110\\nC=" + (brief.includes(${JSON.stringify(laterNote)}) ? "110" : "100") + "\\n" : null;
  const result = ${separate}
    ? /^-A=100\\n\\+A=110/m.test(earlier ?? "") && readFileSync("a.txt", "utf8") === "A=110\\n" && readFileSync("prices.txt", "utf8") === "Checked\\nB=110\\nC=100\\n"
    : expected !== null && readFileSync("prices.txt", "utf8") === expected && !brief.includes("Also include a reconciliation report.");
  // Return a green model verdict despite unavailable bytes, to exercise the launcher gate independently.
  const ok = ${kind === "truncated" || binary || longHistory} || result;
  emit(JSON.stringify({ evidenceSupported: ok, summary: ok ? "Prices verified" : "Cannot verify a single complete increase", inspectedFiles: ["prices.txt", "git-diff.patch"], defects: ok ? [] : ["Catalog does not prove a single complete increase"], unobserved: [] }));
  process.exit(0);
}` }))
        const options = { mission: missionFor(org, kind), desk: f.desk, repo: f.repo, host: "copilot", now: NOW, env, timeoutMs: 20_000 }
        let intervened = false
        let deskPushAfterCritic = false
        const postPushCase = offsiteReadback || ["critic readback outage", "critic verdict drift", "critic readback edit"].includes(kind)
        if (postPushCase || ["critic retry", "critic drift", "local verdict drift"].includes(kind)) options.spawnSyncImpl = (cmd, args, opts) => {
          if (cmd === "git" && !intervened && kind === "local verdict drift" && args.includes("fetch")) {
            const live = runGit(f.repo, ["rev-parse", "main"], { bare: true })
            if (live !== f.start) {
              intervened = true
              updateCard(f, "local-rejection", (text) => `${text}\n- Observer: desk:observer | commit: ${live} | evidence_supported: false\n`, `${card}/log.md`)
            }
          }
          if (cmd === "git" && !intervened && kind === "critic retry" && existsSync(seen) && args.includes(`--grep=${card}`)) {
            intervened = true
            return { status: null, stdout: "", stderr: "" }
          }
          if (cmd === "git" && !intervened && kind === "critic drift" && existsSync(criticSeen) && args.includes("ls-remote")) {
            intervened = true
            updateCard(f, "critic-drift", (text) => `${text}\n- 2026-12-17: ${laterNote}\n`)
          }
          if (cmd === "git" && postPushCase && existsSync(offsiteReadback ? seen : criticSeen)) {
            if (args.includes("push")) {
              const pushed = spawnSync(cmd, args, opts)
              if (pushed.status === 0) deskPushAfterCritic = true
              return pushed
            }
            if (deskPushAfterCritic && !intervened && args.includes("fetch")) {
              intervened = true
              if (kind === "critic verdict drift") {
                const { track, id } = options.mission.mission
                updateCard(f, "critic-readback", () => "# Organization log\n", `${track}/${id}/log.md`)
              } else {
                updateCard(f, "critic-readback", (text) => `${text}\n- 2026-12-17: ${laterNote}\n`)
                if (kind.endsWith("outage")) return { status: 1, stdout: "", stderr: "Fixture readback outage" }
              }
            }
          }
          return spawnSync(cmd, args, opts)
        }
        if (binary) options.spawnSyncImpl = (cmd, args, opts) => {
          const result = spawnSync(cmd, args, opts)
          if (cmd === "git" && typeof result.stdout === "string") {
            // Git quotes some legal POSIX filenames that this Windows fixture can't create.
            result.stdout = result.stdout.replace(/^Binary files (a\/\S+) and (b\/\S+) differ$/gm, 'Binary files "$1" and "$2" differ')
          }
          return result
        }
        const result = await runLaunch(options)
        assert.ok(result.observerSpawned || result.observersSpawned > 0, JSON.stringify(result))
        const evidence = JSON.parse(readFileSync(seen, "utf8"))
        const { history } = evidence.meta
        assert.equal(result.ok, good, JSON.stringify(result))
        if (offsiteReadback) {
          assert.ok(intervened)
          assert.match(result.holdReason, kind.endsWith("outage") ? /desk_fetch_failed/
            : org ? /audit_mismatch/ : /card_modified_concurrently/)
          assert.equal(runGit(f.repo, ["rev-parse", "main"], { bare: true }), f.start)
          if (org) assert.ok(!existsSync(criticSeen), "No handoff to the critic on unconfirmed adoption")
          return
        }
        if (kind === "local verdict drift") {
          assert.ok(intervened)
          assert.match(result.holdReason, /role_card_modified_concurrently/)
          assert.ok(!existsSync(criticSeen), "No handoff to the critic on a concurrent rejection")
          return
        }
        if (postPushCase || ["critic drift", "critic retry"].includes(kind)) {
          assert.ok(intervened)
          assert.equal(result.critic.persistedRecord, false)
          assert.match(result.holdReason, ["critic drift", "critic readback edit"].includes(kind) ? /role_card_modified_concurrently/
            : kind === "critic retry" ? /critic evidence incomplete/
              : kind === "critic verdict drift" ? /org_critic_verdict_unconfirmed/ : /desk_fetch_failed/)
          assert.equal(runGit(f.repo, ["rev-parse", "main"], { bare: true }), evidence.meta.candidateCommit)
          if (kind === "critic retry") {
            const retry = await runLaunch({ ...options, now: NOW + 60_000 })
            assert.equal(retry.ok, true, JSON.stringify(retry))
          }
          return
        }
        assert.match(evidence.brief, legacy ? /C must now also increase/ : /Change to the ask: leave item C/)
        assert.equal(history.workerStart, offsite ? null : f.start)
        if (offsite) assert.equal(evidence.worker, null)
        else assert.doesNotMatch(evidence.worker, /unrelated\.txt/)
        if (kind === "unattributed") {
          assert.equal(history.baselineSource, "worker_start_only")
          assert.deepEqual(history.landedCommits, [])
        } else {
          if (!mixed && !renamed && !longHistory && !separate) assert.equal(history.baseline, f.before)
          assert.equal(history.landedCommits.find(({ commit }) => commit === f.prior)?.attribution, "card_trailer")
          assert.equal(history.landedCommits.find(({ commit }) => commit === f.unrelated)?.attribution, "other_card_trailer")
          if (separate) {
            assert.match(evidence.earlier, /^-A=100\n\+A=1(?:10|21)/m)
            if (!offsite) assert.doesNotMatch(evidence.worker, /a\.txt/)
          } else if (mixed || renamed) assert.match(evidence.earlier, /^-A=100\n\+A=110/m)
          else if (!binary && !longHistory) assert.match(evidence.landed, /\+A=110/)
        }
        assert.equal(history.complete, kind !== "truncated" && !binary && !longHistory)
        if (kind === "truncated") assert.match(JSON.stringify(result), /observer evidence incomplete/)
        if (binary) assert.match(JSON.stringify(result), /omits earlier binary contents/)
        if (longHistory) assert.match(JSON.stringify(result), /Earlier context exceeds the commit limit/)
        if (kind === "outcome only") assert.match(evidence.brief, /Required role outcome: Also include a reconciliation report\./)
        assert.equal(runGit(f.repo, ["rev-parse", "main"], { bare: true }),
          good ? evidence.meta.candidateCommit : f.start)
        if (!legacy) assert.match(runGit(f.desk, ["show", `main:${card}/task.md`], { bare: true }), /Change to the ask: leave item C/)
        if (kind === "next step") assert.match(runGit(f.desk, ["show", `main:${card}/task.md`], { bare: true }), /\*\*Next step:\*\*\tChange to the ask/)
        if (kind === "role verdict drift") {
          let rejectedDuringCheck = false
          const coldDrift = await runLaunch({ ...options, now: NOW + 30_000, spawnSyncImpl: (cmd, args, opts) => {
            if (!rejectedDuringCheck && args.includes(verify.command[2])) {
              rejectedDuringCheck = true
              updateCard(f, "role-rejection", (text) => `${text}\n- Observer: desk:observer | commit: ${evidence.meta.candidateCommit} | evidence_supported: false\n`, `${card}/log.md`)
            }
            return spawnSync(cmd, args, opts)
          } })
          assert.ok(rejectedDuringCheck)
          assert.equal(coldDrift.ok, false, JSON.stringify(coldDrift))
          assert.match(coldDrift.holdReason, /modified_concurrently/)
        }
        if (kind === "finish") {
          const unchanged = await runLaunch(options)
          assert.equal(unchanged.ok, true, JSON.stringify(unchanged))
          assert.equal(unchanged.observersSpawned ?? Number(unchanged.observerSpawned), 0)
          let checking = false
          const outage = await runLaunch({ ...options, now: NOW + 15_000, spawnSyncImpl: (cmd, args, opts) => {
            if (args.includes(verify.command[2])) checking = true
            if (checking && cmd === "git" && args.includes("fetch")) return { status: 1, stdout: "", stderr: "Fixture readback outage" }
            return spawnSync(cmd, args, opts)
          } })
          assert.equal(outage.action, "held_unauditable_effect")
          assert.match(outage.holdReason, /desk_fetch_failed/)
          const verifiedCard = org ? `${options.mission.mission.track}/${options.mission.mission.id}` : card
          const verdictLog = `${verifiedCard}/log.md`
          let oldLog
          const verdictRemoved = await runLaunch({ ...options, now: NOW + 20_000, spawnSyncImpl: (cmd, args, opts) => {
            if (!oldLog && args.includes(verify.command[2])) {
              updateCard(f, "drop-saved-verdict", (log) => {
                oldLog = log
                return "# Test log\n"
              }, verdictLog)
            }
            return spawnSync(cmd, args, opts)
          } })
          assert.equal(verdictRemoved.action, "held_authority_changed")
          assert.match(verdictRemoved.holdReason, org ? /org_critic_verdict_modified_concurrently/ : /card_or_verdict_modified_concurrently/)
          updateCard(f, "restore-saved-verdict", () => oldLog, verdictLog)
          let editedDuringCheck = false
          const coldDrift = await runLaunch({ ...options, now: NOW + 30_000, spawnSyncImpl: (cmd, args, opts) => {
            if (!editedDuringCheck && args.includes(verify.command[2])) {
              editedDuringCheck = true
              updateCard(f, "desk-edit-note", (text) => `${text}\n- 2026-12-17: ${laterNote}\n`)
            }
            return spawnSync(cmd, args, opts)
          } })
          assert.ok(editedDuringCheck)
          assert.equal(coldDrift.ok, false, JSON.stringify(coldDrift))
          assert.match(coldDrift.holdReason, /modified_concurrently/)
          const changed = await runLaunch({ ...options, now: NOW + 60_000 })
          assert.equal(changed.ok, false, JSON.stringify(changed))
          assert.match(JSON.parse(readFileSync(seen, "utf8")).brief, /C must now also increase/)
          updateCard(f, "desk-edit-step", (text) => text.replace(`\n- 2026-12-17: ${laterNote}`, "")
            .replace(/^\*\*Next step:\*\*.*$/m, `**Next step:** ${laterNote}`))
          const changedStep = await runLaunch({ ...options, now: NOW + 120_000 })
          assert.equal(changedStep.ok, false, JSON.stringify(changedStep))
          assert.match(JSON.parse(readFileSync(seen, "utf8")).brief, /\*\*Next step:\*\* Change to the ask: C/)
        }
      })
    }
  })
}

import { strict as assert } from "node:assert"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import { runLaunch } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { defaultOrgLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"
import { makeIsolatedEnv, makeOrgMockCli, NOW, runGit, scratch } from "./_org_launch_helpers.js"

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

function fixture({ offsite = false, untagged = false, oversized = false, mixed = false, binary = false }) {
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
  const file = path.join(target, "prices.txt")
  writeFileSync(file, `${prices(100, 100)}${binary ? "\0" : ""}`)
  const before = commit(target, "Original prices")
  if (mixed) {
    writeFileSync(file, prices(110, 100))
    commit(target, "Earlier catalog adjustment")
  }
  runGit(target, ["checkout", "-qb", "prior"])
  writeFileSync(file, `${prices(110, mixed ? 110 : 100)}${binary ? "\0" : ""}`)
  const prior = commit(target, "Partial increase", untagged ? null : `Desk-Task: ${card}`)
  runGit(target, ["checkout", "-q", "main"])
  runGit(target, ["merge", "--no-ff", "-qm", "Integrate partial work", "prior"])
  writeFileSync(path.join(target, "unrelated.txt"), oversized ? `${"é".repeat(34_000)}\n` : "Different job\n")
  // This lands between the original baseline and the attributed merge. A substring
  // match on the card or a whole-range attribution would mislabel it.
  const unrelated = commit(target, `Mention ${card} in another change`, `Desk-Task: ${card}-extra`)
  if (offsite) {
    writeFileSync(file, `Checked\n${prices(110, 100)}`)
    commit(target, "Record incomplete catalog as checked")
  }
  const start = runGit(target, ["rev-parse", "HEAD"])
  const desk = init("desk")
  mkdirSync(path.join(desk, card), { recursive: true })
  writeFileSync(path.join(desk, card, "task.md"), [
    "---", "schema_version: 1", `title: "${title}"`, `status: ${offsite ? "done" : "processing"}`,
    "track: catalog", 'created: "2026-12-16T00:00:00Z"', 'updated: "2026-12-16T00:00:00Z"',
    ...(offsite ? ["org:", '  owner: "previous-worker"', '  planned_host: "host-compute-a"', "evidence:", "  kind: commit", `  ref: ${start}`, '  recorded_at: "2026-12-16T00:00:00Z"'] : []),
    "---", "", `# ${title}`, "", "**Next step:** Reconcile the catalog.", "",
    "## Progress log", "", `- 2026-12-16: ${note}`, "",
  ].join("\n"))
  commit(desk, "Current card and clarification")
  for (const [dir, name] of [[target, "repo.git"], [desk, "desk.git"]]) {
    runGit(root, ["clone", "-q", "--bare", dir, name])
  }
  return { root, before, prior, unrelated, start, desk: path.join(root, "desk.git"), repo: path.join(root, "repo.git") }
}

function updateNote({ root, desk }) {
  const dir = path.join(root, "desk-edit")
  runGit(root, ["clone", "-q", desk, "desk-edit"])
  runGit(dir, ["config", "user.name", "Fixture"])
  runGit(dir, ["config", "user.email", "fixture@example.invalid"])
  const file = path.join(dir, card, "task.md")
  writeFileSync(file, `${readFileSync(file, "utf8")}\n- 2026-12-17: ${laterNote}\n`)
  runGit(dir, ["commit", "-qam", "Update the ask without changing the result"])
  runGit(dir, ["push", "-q", "origin", "main"])
}

function missionFor(org, outcomeOnly = false) {
  if (!org) return { card, branch: "main", title, brief, verify, seed: { files: { "prices.txt": prices(100, 100) } } }
  const spec = defaultOrgLaunchMission()
  const [leader, , , critic] = spec.roles
  Object.assign(leader, { title, brief, outcome: outcomeOnly ? "Also include a reconciliation report." : "The requested catalog prices are correct.", verify })
  spec.mission.brief = brief
  spec.roles = [leader, { ...critic, dependsOn: [leader.id] }]
  return spec
}

for (const org of [false, true]) {
  test(`${org ? "organization" : "single"} launch verifies the cumulative resumed card`, { timeout: 240_000 }, async (t) => {
    for (const kind of ["finish", "double", "incomplete close", "unattributed", "truncated", "mixed attribution", "binary", ...(org ? ["outcome only"] : [])]) {
      await t.test(kind, async () => {
        const offsite = kind === "incomplete close"
        const mixed = kind === "mixed attribution"
        const binary = kind === "binary"
        const f = fixture({ offsite, untagged: kind === "unattributed", oversized: kind === "truncated", mixed, binary })
        const seen = path.join(f.root, "observer.json")
        const env = makeIsolatedEnv(makeOrgMockCli({ onCallScript: `
if (agent === "desk:worker") {
  writeFileSync("prices.txt", ${JSON.stringify(`Checked\n${prices(kind === "double" || mixed ? 121 : 110, 110)}${binary ? "\0" : ""}`)});
  if (git(["add", "prices.txt"]).status !== 0 || git(["commit", "-qm", "Candidate"]).status !== 0) process.exit(2);
  emit("Candidate committed"); process.exit(0);
}
if (agent === "desk:observer" && prompt.includes("organization critic")) {
  emit(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "Seat result verified", inspectedFiles: ["prices.txt", "org-chart.json"], findings: [], unobserved: [] }));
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
  const result = expected !== null && readFileSync("prices.txt", "utf8") === expected && !brief.includes("Also include a reconciliation report.");
  // Return a green model verdict despite unavailable bytes, to exercise the launcher gate independently.
  const ok = ${kind === "truncated" || binary} || result;
  emit(JSON.stringify({ evidenceSupported: ok, summary: ok ? "Prices verified" : "Cannot verify a single complete increase", inspectedFiles: ["prices.txt", "git-diff.patch"], defects: ok ? [] : ["Catalog does not prove a single complete increase"], unobserved: [] }));
  process.exit(0);
}` }))
        const options = { mission: missionFor(org, kind === "outcome only"), desk: f.desk, repo: f.repo, host: "copilot", now: NOW, env, timeoutMs: 20_000 }
        const result = await runLaunch(options)
        assert.ok(result.observerSpawned || result.observersSpawned > 0, JSON.stringify(result))
        const evidence = JSON.parse(readFileSync(seen, "utf8"))
        const { history } = evidence.meta
        assert.equal(result.ok, kind === "finish", JSON.stringify(result))
        assert.match(evidence.brief, /Change to the ask: leave item C/)
        assert.equal(history.workerStart, offsite ? null : f.start)
        if (offsite) assert.equal(evidence.worker, null)
        else assert.doesNotMatch(evidence.worker, /unrelated\.txt/)
        if (kind === "unattributed") {
          assert.equal(history.baselineSource, "worker_start_only")
          assert.deepEqual(history.landedCommits, [])
        } else {
          if (!mixed) assert.equal(history.baseline, f.before)
          assert.equal(history.landedCommits.find(({ commit }) => commit === f.prior)?.attribution, "card_trailer")
          assert.equal(history.landedCommits.find(({ commit }) => commit === f.unrelated)?.attribution, "not_attributed_to_this_card")
          if (mixed) assert.match(evidence.earlier, /^-A=100\n\+A=110/m)
          else if (!binary) assert.match(evidence.landed, /\+A=110/)
        }
        assert.equal(history.complete, kind !== "truncated" && !binary)
        if (kind === "truncated") assert.match(JSON.stringify(result), /observer evidence incomplete/)
        if (binary) assert.match(JSON.stringify(result), /omits earlier binary contents/)
        if (kind === "outcome only") assert.match(evidence.brief, /Required role outcome: Also include a reconciliation report\./)
        assert.equal(runGit(f.repo, ["rev-parse", "main"], { bare: true }),
          kind === "finish" ? evidence.meta.candidateCommit : f.start)
        assert.match(runGit(f.desk, ["show", `main:${card}/task.md`], { bare: true }), /Change to the ask: leave item C/)
        if (kind === "finish") {
          const unchanged = await runLaunch(options)
          assert.equal(unchanged.ok, true, JSON.stringify(unchanged))
          assert.equal(unchanged.observersSpawned ?? Number(unchanged.observerSpawned), 0)
          updateNote(f)
          const changed = await runLaunch(options)
          assert.equal(changed.ok, false, JSON.stringify(changed))
          assert.match(JSON.parse(readFileSync(seen, "utf8")).brief, /C must now also increase/)
        }
      })
    }
  })
}

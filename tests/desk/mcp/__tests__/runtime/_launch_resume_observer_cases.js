import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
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
const comparisonPrices = (a, b, separate) => separate ? `B=${b}\nC=100\n` : prices(a, b)

function fixture({ offsite = false, untagged = false, oversized = false, mixed = false, binary = false, renamed = false, longHistory = false, legacy = false, separate = false, doubled = false, otherBinary = false, wide = false, mergedBinary = false, noteInStep = false }) {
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
  for (const [dir, name] of [[target, "repo.git"], [desk, "desk.git"]]) {
    runGit(root, ["clone", "-q", "--bare", dir, name])
  }
  return { root, before, prior, unrelated, start, widePaths, desk: path.join(root, "desk.git"), repo: path.join(root, "repo.git") }
}

function updateCard({ root, desk }, suffix, edit, filePath = `${card}/task.md`) {
  const dir = path.join(root, suffix)
  runGit(root, ["clone", "-q", desk, suffix])
  runGit(dir, ["config", "user.name", "Fixture"])
  runGit(dir, ["config", "user.email", "fixture@example.invalid"])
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

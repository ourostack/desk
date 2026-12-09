// Tests for the Desk friction self-reporting loop:
// - Root-cause clustering across _meta/friction.md, <track>/_friction/*.md (excluding _archive/) and _meta/improvement/*.md
// - Batched GraphQL GitHub issue/PR reconciliation (one query per repo) and strict evidence rules
// - Atomic reconciliation apply + entry-only cluster archiving under lock
// - Cluster-level batch ship/close + single-motion friction archiving in improvement_update
// - Trusted autonomous drain authorization, explicit opt-out, headless evaluator guard, and cluster concurrency exclusion
// - Cheap offline desk_status friction_backlog reporting (full + compact)

import "../_isolated_env.mjs"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { osEnv } from "../_os_env.js"
import {
  clusterOpenFriction,
  frictionBacklogSummary,
  parseFrictionMarkdown,
  reconcileGithubRefs,
  rollupFriction,
  scanOpenFriction,
} from "../../../../../plugins/desk/mcp/src/desk/friction-rollup.js"
import {
  cardKey,
  openImprovement,
  readCards,
} from "../../../../../plugins/desk/mcp/src/desk/improvement-cards.js"
import { isAutonomousDrainAuthorized, readDrainConfig } from "../../../../../plugins/desk/mcp/src/desk/improvement-authority.js"
import { friction_rollup } from "../../../../../plugins/desk/mcp/src/tools/friction-rollup.js"
import { improvement_next, improvement_update } from "../../../../../plugins/desk/mcp/src/tools/improvement.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"

const FP1 = "11111111111111111111111111111111"
const FP2 = "22222222222222222222222222222222"
const FP3 = "33333333333333333333333333333333"
const FP4 = "44444444444444444444444444444444"
const FP5 = "55555555555555555555555555555555"
const PR_URL = "https://github.com/ourostack/desk/pull/420"

const NOW = new Date("2026-12-09T18:00:00.000Z")
const RECENT = new Date("2026-12-09T12:00:00.000Z")
const OLD = new Date("2026-12-01T12:00:00.000Z")

async function mkMachineEnv(prefix = "desk-rollup-state-") {
  const state = await mkTempRoot(prefix)
  return osEnv({ HOME: state, XDG_STATE_HOME: path.join(state, "state") })
}

async function mkGitDesk(prefix = "desk-rollup-") {
  const deskRoot = await mkTempRoot(prefix)
  const git = (...args) => {
    const res = spawnSync("git", ["-C", deskRoot, "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" })
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`)
    return res.stdout
  }
  git("init", "-q", "-b", "main")
  git("config", "user.email", "test@example.com")
  git("config", "user.name", "Test")
  git("config", "commit.gpgsign", "false")
  await fs.mkdir(path.join(deskRoot, "_meta"), { recursive: true })
  await fs.writeFile(path.join(deskRoot, "AGENTS.md"), "# Desk\n", "utf8")
  git("add", "AGENTS.md")
  git("commit", "-q", "-m", "initial")
  return { deskRoot, git }
}

test("clustering groups duplicate and related entries into unified root-cause clusters while excluding _archive and landed entries", async () => {
  const deskRoot = await mkTempRoot("desk-cluster-")
  await fs.mkdir(path.join(deskRoot, "_meta"), { recursive: true })
  await fs.mkdir(path.join(deskRoot, "ops", "_friction", "_archive"), { recursive: true })

  // 5 git-sync entries + 4 waiting-state entries + 3 mcp-footprint entries + 1 already landed entry
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), [
    "# Friction log",
    "",
    "## 2026-12-09 — commit_unknown after push timeout",
    "**What happened**: task_update returned commit_unknown after index.lock contention.",
    "System friction: \"commit_unknown on push\"; plugin `desk`, class `mcp_tool`, measure `tool_failures`, evidence jobs none yet.",
    `Improvement card key: \`friction_candidate:${FP1}\`.`,
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-09 — desk_push_blocked on state branch",
    "**What happened**: Git sync hit push_blocked when state branch diverged.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-09 — commit_failed during concurrent save",
    "**What happened**: Second session saw commit_failed on index.lock.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-09 — commit_unknown repeat on friction save",
    "**What happened**: Same commit_unknown error after merge conflict.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-09 — git sync unpushed commits warning",
    "**What happened**: Desk stayed behind origin with unpushed commits.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-09 — Heartbeat restarts waiting card #1",
    "**What happened**: Heartbeat woke a waiting card prematurely.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-09 — Heartbeat restarts waiting card #2",
    "**What happened**: Stalled nudge fired on a waiting card.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-09 — Heartbeat lease re-arm loop",
    "**What happened**: Waiting state lease re-armed after idle.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-09 — Heartbeat waiting state churn",
    "**What happened**: Heartbeat restarted waiting card again.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-09 — Already landed item should be ignored",
    "**What happened**: Something fixed last week.",
    "**Status**: landed in ourostack/desk commit `abcdef1` (PR #99) — fixed.",
  ].join("\n"), "utf8")

  // Track-local MCP footprint entries (3 items)
  await fs.writeFile(path.join(deskRoot, "ops", "_friction", "2026-12-09-mcp-memory.md"), [
    "<!-- desk-friction:v2 theme=mcp-memory -->",
    "",
    "## 2026-12-09 — idle-proxy RSS growth",
    "**What happened**: MCP idle-proxy held 600MB RSS after idle.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-09 — MCP server cold start respawn",
    "**What happened**: bootstrap.cjs respawned MCP server with high memory footprint.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-09 — idle-proxy OOM kill",
    "**What happened**: idle-proxy hit OOM under multiple sessions.",
    "**Status**: open.",
  ].join("\n"), "utf8")

  // Archived track file MUST be excluded!
  await fs.writeFile(path.join(deskRoot, "ops", "_friction", "_archive", "2026-11-01-old.md"), "## 2026-11-01 — Old archived snag\n**Status**: open.\n", "utf8")

  // Linked open card for FP1 (should link to entry #0 and NOT double count!)
  await openImprovement({ deskRoot, personPrefix: "", key: cardKey("friction_candidate", FP1), source: "friction_candidate", evidence: [`fingerprint:${FP1}`], plugin: "desk", signal: "tool_failures", now: RECENT })

  const rollup = await rollupFriction({ deskRoot, now: NOW })
  assert.equal(rollup.status, "ok")
  assert.equal(rollup.drain_due, true)
  assert.equal(rollup.totals.total_open, 12, "5 git-sync + 4 waiting-state + 3 mcp-footprint; landed and archived excluded, linked card not double counted")
  assert.equal(rollup.ready_clusters.length, 3)

  const byId = Object.fromEntries(rollup.ready_clusters.map((c) => [c.cluster_id, c]))
  assert.equal(byId["desk:git-sync"].count, 5)
  assert.deepEqual(byId["desk:git-sync"].card_keys, [`friction_candidate:${FP1}`])
  assert.equal(byId["desk:git-sync"].recommended_action, "drain_cluster")
  assert.equal(byId["desk:waiting-state"].count, 4)
  assert.equal(byId["desk:mcp-footprint"].count, 3)
  // Ordered largest count first
  assert.deepEqual(rollup.ready_clusters.map((c) => c.cluster_id), ["desk:git-sync", "desk:waiting-state", "desk:mcp-footprint"])
})

test("threshold fallbacks: backlog overflow promotes top cluster, age >= 72h triggers drain_due, and andon ranks first", async () => {
  const deskRoot = await mkTempRoot("desk-thresholds-")
  await fs.mkdir(path.join(deskRoot, "_meta"), { recursive: true })

  // 8 completely unrelated fresh singletons (count=1 each, age < 72h, total >= 8)
  const singletons = [
    "## 2026-12-09 — Alpha zebra widget\n**Status**: open.",
    "## 2026-12-09 — Bravo yak turbine\n**Status**: open.",
    "## 2026-12-09 — Charlie xenon lantern\n**Status**: open.",
    "## 2026-12-09 — Delta walrus compass\n**Status**: open.",
    "## 2026-12-09 — Echo velvet prism\n**Status**: open.",
    "## 2026-12-09 — Foxtrot quartz anvil\n**Status**: open.",
    "## 2026-12-09 — Golf pelican rudder\n**Status**: open.",
    "## 2026-12-09 — Hotel orchid cauldron\n**Status**: open.",
  ]
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), singletons.join("\n\n---\n\n"), "utf8")

  const overflow = await rollupFriction({ deskRoot, now: NOW })
  assert.equal(overflow.totals.total_open, 8)
  assert.equal(overflow.clusters.length, 8, "unrelated singletons stay distinct, not lumped into one bucket")
  assert.equal(overflow.drain_due, true)
  assert.equal(overflow.ready_clusters.length, 1, "backlog overflow promotes top cluster so ready_clusters is non-empty")

  // Age threshold alone (1 entry older than 72h)
  const agedDesk = await mkTempRoot("desk-aged-")
  await fs.mkdir(path.join(agedDesk, "_meta"), { recursive: true })
  await fs.writeFile(path.join(agedDesk, "_meta", "friction.md"), "## 2026-12-01 — Aged single snag\n**Status**: open.\n", "utf8")
  const aged = await rollupFriction({ deskRoot: agedDesk, now: NOW })
  assert.equal(aged.drain_due, true)
  assert.equal(aged.ready_clusters.length, 1)
  assert.ok(aged.ready_clusters[0].oldest_age_hours >= 72)

  // Andon card always ranks #1 even against a larger cluster
  await openImprovement({ deskRoot, personPrefix: "", key: cardKey("andon", "ourostack/factory#5"), source: "andon", evidence: ["issue:ourostack/factory#5"], plugin: "desk", signal: null, now: RECENT })
  const withAndon = await rollupFriction({ deskRoot, now: NOW })
  assert.equal(withAndon.ready_clusters[0].has_andon, true)
  assert.equal(withAndon.ready_clusters[0].cluster_id, "desk:andon")
})

test("batched GraphQL reconciliation runs ONE query per repo, obeys strict evidence rules, and apply closes/ships cards + archives entries in one commit", async () => {
  const { deskRoot, git } = await mkGitDesk("desk-reconcile-")
  const env = await mkMachineEnv()

  // Card 1: desk_problem #101 -> CLOSED with merged closing PR #150 -> should become shipped!
  const keyClosedWithPr = cardKey("desk_problem", "ourostack/desk#101")
  // Card 2: desk_problem #102 -> CLOSED without PR -> should become closed_unverified (reconciled)!
  const keyClosedNoPr = cardKey("desk_problem", "ourostack/desk#102")
  // Card 3: desk_problem #103 -> OPEN -> must stay open!
  const keyStillOpen = cardKey("desk_problem", "ourostack/desk#103")
  // Card 4: friction_candidate linked to closed unmerged PR #104 -> must stay open!
  const keyUnmergedPr = cardKey("friction_candidate", FP2)
  // Card 5: desk_problem #105 -> CLOSED, but holds a LIVE claim -> must be skipped!
  const keyLiveClaim = cardKey("desk_problem", "ourostack/desk#105")

  for (const [k, src, ev] of [
    [keyClosedWithPr, "desk_problem", ["issue:ourostack/desk#101"]],
    [keyClosedNoPr, "desk_problem", ["issue:ourostack/desk#102"]],
    [keyStillOpen, "desk_problem", ["issue:ourostack/desk#103"]],
    [keyUnmergedPr, "friction_candidate", ["pr:ourostack/desk#104"]],
    [keyLiveClaim, "desk_problem", ["issue:ourostack/desk#105"]],
  ]) {
    await openImprovement({ deskRoot, personPrefix: "", key: k, source: src, evidence: ev, plugin: "desk", signal: null, now: RECENT })
  }

  // Open one older card and claim it so it holds a live claim (reconciliation must skip live-claimed cards).
  const keyOldLive = cardKey("desk_problem", "ourostack/desk#109")
  await openImprovement({ deskRoot, personPrefix: "", key: keyOldLive, source: "desk_problem", evidence: ["issue:ourostack/desk#109"], plugin: "desk", signal: null, now: OLD })
  git("add", "_meta/improvement")
  git("commit", "-q", "-m", "seed cards")
  const liveClaimed = await improvement_next({ deskRoot, input: {}, env, now: NOW, schedulePush: () => {} })
  assert.equal(liveClaimed.status, "claimed")
  assert.equal(liveClaimed.card.key, keyOldLive)

  // Friction entries referencing issues across TWO repos (ourostack/desk and ourostack/shepherd)
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), [
    "## 2026-12-08 — Closed desk issue with PR",
    "**What happened**: Snag tracked in https://github.com/ourostack/desk/issues/101.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-08 — Closed shepherd issue",
    "**What happened**: Shepherd snag at https://github.com/ourostack/shepherd/issues/201.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-08 — Multi-link entry (1 closed + 1 open)",
    "**What happened**: See https://github.com/ourostack/desk/issues/102 and https://github.com/ourostack/desk/issues/103.",
    "**Status**: open.",
    "",
    "---",
    "",
    "## 2026-12-08 — Missing/404 issue should stay open",
    "**What happened**: Ghost link https://github.com/ourostack/desk/issues/999.",
    "**Status**: open.",
  ].join("\n"), "utf8")
  git("add", "_meta/friction.md")
  git("commit", "-q", "-m", "seed friction")

  const queries = []
  const graphqlRunner = async ({ owner, repo, numbers }) => {
    queries.push({ repo: `${owner}/${repo}`, numbers: [...numbers] })
    const repository = {}
    numbers.forEach((num, idx) => {
      const key = `i${idx}`
      if (repo === "desk") {
        if (num === 101) repository[key] = { __typename: "Issue", number: 101, state: "CLOSED", stateReason: "COMPLETED", url: "https://github.com/ourostack/desk/issues/101", closedAt: "2026-12-09T01:00:00Z", closedByPullRequestsReferences: { nodes: [{ url: "https://github.com/ourostack/desk/pull/150", merged: true, mergedAt: "2026-12-09T01:00:00Z" }] } }
        else if (num === 102) repository[key] = { __typename: "Issue", number: 102, state: "CLOSED", stateReason: "NOT_PLANNED", url: "https://github.com/ourostack/desk/issues/102", closedAt: "2026-12-09T01:00:00Z", closedByPullRequestsReferences: { nodes: [] } }
        else if (num === 103) repository[key] = { __typename: "Issue", number: 103, state: "OPEN", stateReason: null, url: "https://github.com/ourostack/desk/issues/103", closedAt: null, closedByPullRequestsReferences: { nodes: [] } }
        else if (num === 104) repository[key] = { __typename: "PullRequest", number: 104, state: "CLOSED", merged: false, url: "https://github.com/ourostack/desk/pull/104", closedAt: "2026-12-09T01:00:00Z" }
        else if (num === 105) repository[key] = { __typename: "Issue", number: 105, state: "OPEN", stateReason: null, url: "https://github.com/ourostack/desk/issues/105", closedAt: null, closedByPullRequestsReferences: { nodes: [] } }
        else if (num === 109) repository[key] = { __typename: "Issue", number: 109, state: "CLOSED", stateReason: "COMPLETED", url: "https://github.com/ourostack/desk/issues/109", closedAt: "2026-12-09T01:00:00Z", closedByPullRequestsReferences: { nodes: [] } }
        else repository[key] = null // 999 missing -> unknown
      } else if (repo === "shepherd") {
        if (num === 201) repository[key] = { __typename: "Issue", number: 201, state: "CLOSED", stateReason: "COMPLETED", url: "https://github.com/ourostack/shepherd/issues/201", closedAt: "2026-12-09T02:00:00Z", closedByPullRequestsReferences: { nodes: [] } }
      }
    })
    return { ok: true, data: { repository } }
  }

  const pushes = []
  const result = await friction_rollup({
    deskRoot,
    input: { reconcile: true, apply: true },
    now: NOW,
    graphqlRunner,
    schedulePush: (arg) => pushes.push(arg),
  })

  assert.equal(result.status, "ok")
  assert.equal(result.reconcile.queries_run, 2, "exactly ONE batched GraphQL query per repo")
  assert.deepEqual(queries.map((q) => q.repo).sort(), ["ourostack/desk", "ourostack/shepherd"])

  // Verify applied dispositions
  assert.deepEqual(result.applied.shipped_cards, [keyClosedWithPr])
  assert.deepEqual(result.applied.closed_cards, [keyClosedNoPr])
  assert.deepEqual(result.applied.skipped_live_claims, [keyOldLive])
  assert.equal(result.applied.archived_entries, 2, "only the 2 fully resolved entries archived; multi-link and missing stay open")
  assert.equal(result.applied.commit, "committed")
  assert.equal(pushes.length, 1)

  // Verify ALL card + friction + archive updates landed in ONE atomic Git commit!
  const changedInCommit = git("show", "--name-only", "--format=", "HEAD").trim().split("\n").filter(Boolean)
  assert.ok(changedInCommit.some((f) => f === "_meta/friction.md"))
  assert.ok(changedInCommit.some((f) => f === "_meta/_archive/friction-2026-12-09-reconciled.md"))
  assert.equal(changedInCommit.filter((f) => f.startsWith("_meta/improvement/")).length, 2)

  // Verify cards on disk
  const afterCards = Object.fromEntries((await readCards({ deskRoot, personPrefix: "" })).cards.map((c) => [c.key, c]))
  assert.equal(afterCards[keyClosedWithPr].state, "shipped")
  assert.equal(afterCards[keyClosedWithPr].countermeasure, "https://github.com/ourostack/desk/pull/150")
  assert.equal(afterCards[keyClosedNoPr].state, "closed_unverified")
  assert.equal(afterCards[keyClosedNoPr].close_reason, "reconciled")
  assert.equal(afterCards[keyStillOpen].state, "open")
  assert.equal(afterCards[keyUnmergedPr].state, "open", "closed unmerged PR must NOT resolve card")
  assert.equal(afterCards[keyOldLive].state, "claimed", "live-claimed card must NOT be closed by reconciliation")

  // Verify remaining live friction file still holds multi-link & missing entries untouched, and archive holds verbatim resolved entries
  const liveText = await fs.readFile(path.join(deskRoot, "_meta", "friction.md"), "utf8")
  assert.ok(liveText.includes("Multi-link entry"))
  assert.ok(liveText.includes("Missing/404 issue"))
  assert.equal(liveText.includes("Closed desk issue with PR"), false)
  assert.equal(liveText.includes("Closed shepherd issue"), false)

  const archiveText = await fs.readFile(path.join(deskRoot, "_meta", "_archive", "friction-2026-12-09-reconciled.md"), "utf8")
  assert.ok(archiveText.includes("Closed desk issue with PR"))
  assert.ok(archiveText.includes("https://github.com/ourostack/desk/pull/150"))
  assert.ok(archiveText.includes("Closed shepherd issue"))
})

test("improvement_update batch-ships a whole cluster and archives matching friction entries in ONE atomic commit, refusing if a sibling is live-claimed by another machine", async () => {
  const { deskRoot, git } = await mkGitDesk("desk-batch-")
  const env1 = await mkMachineEnv("desk-m1-")
  const env2 = await mkMachineEnv("desk-m2-")

  const keys = [FP1, FP2, FP3].map((fp) => cardKey("friction_candidate", fp))
  for (const fp of [FP1, FP2, FP3]) {
    await openImprovement({ deskRoot, personPrefix: "", key: cardKey("friction_candidate", fp), source: "friction_candidate", evidence: [`fingerprint:${fp}`], plugin: "desk", signal: "tool_failures", now: RECENT })
  }
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), [
    `## 2026-12-09 — commit_unknown snag 1\n**What happened**: commit_unknown #1.\nImprovement card key: \`${keys[0]}\`.\n**Status**: open.`,
    `## 2026-12-09 — commit_unknown snag 2\n**What happened**: commit_unknown #2.\nImprovement card key: \`${keys[1]}\`.\n**Status**: open.`,
    `## 2026-12-09 — commit_unknown snag 3\n**What happened**: commit_unknown #3.\nImprovement card key: \`${keys[2]}\`.\n**Status**: open.`,
    `## 2026-12-09 — Unrelated open entry\n**What happened**: Something else entirely.\n**Status**: open.`,
  ].join("\n\n---\n\n"), "utf8")
  git("add", "_meta")
  git("commit", "-q", "-m", "seed cluster")

  // Machine 1 claims the cluster via cluster_id
  const claim1 = await improvement_next({ deskRoot, input: { cluster_id: "desk:git-sync" }, env: env1, now: NOW, schedulePush: () => {} })
  assert.equal(claim1.status, "claimed")
  assert.equal(claim1.cluster.cluster_id, "desk:git-sync")
  assert.equal(claim1.cluster.card_keys.length, 3)

  // Machine 2 trying to claim the same cluster_id MUST be refused with claim_held (no collision!)
  const collision = await improvement_next({ deskRoot, input: { cluster_id: "desk:git-sync" }, env: env2, now: NOW, schedulePush: () => {} })
  assert.equal(collision.status, "claim_held")
  assert.equal(collision.key, claim1.card.key)

  // Machine 2 calling ordinary improvement_next({}) MUST skip contested siblings in Machine 1's active cluster
  const skipContested = await improvement_next({ deskRoot, input: {}, env: env2, now: NOW, schedulePush: () => {} })
  assert.equal(skipContested.status, "none_open")

  // Now open an unrelated card in another cluster -> Machine 2 claims that uncontested cluster cleanly
  const otherKey = cardKey("friction_candidate", FP4)
  await openImprovement({ deskRoot, personPrefix: "", key: otherKey, source: "friction_candidate", evidence: [`fingerprint:${FP4}`], plugin: "shepherd", signal: null, now: RECENT })
  const claim2 = await improvement_next({ deskRoot, input: {}, env: env2, now: NOW, schedulePush: () => {} })
  assert.equal(claim2.status, "claimed")
  assert.equal(claim2.card.key, otherKey)

  // Machine 1 trying to batch-ship including Machine 2's live-claimed card MUST refuse with claim_held_by_other (writing nothing!)
  const badBatch = await improvement_update({
    deskRoot,
    input: { key: claim1.card.key, claim_id: claim1.claim_id, card_keys: [...keys, otherKey], countermeasure: PR_URL, archive_friction: true },
    now: NOW,
    schedulePush: () => {},
  })
  assert.equal(badBatch.status, "refused")
  assert.equal(badBatch.result, "claim_held_by_other")
  assert.equal(badBatch.key, otherKey)

  // Machine 1 batch-ships its own 3-card cluster + archives all 3 matching friction entries in ONE atomic commit!
  const shipped = await improvement_update({
    deskRoot,
    input: { key: claim1.card.key, claim_id: claim1.claim_id, card_keys: keys, countermeasure: PR_URL, archive_friction: true },
    now: NOW,
    schedulePush: () => {},
  })
  assert.equal(shipped.status, "updated")
  assert.equal(shipped.state, "shipped")
  assert.equal(shipped.updated_keys.length, 3)
  assert.equal(shipped.archived_entries, 3)

  // Verify ONE atomic commit contains all 3 cards + live friction.md + archive file!
  const filesInCommit = git("show", "--name-only", "--format=", "HEAD").trim().split("\n").filter(Boolean)
  assert.equal(filesInCommit.filter((f) => f.startsWith("_meta/improvement/")).length, 3)
  assert.ok(filesInCommit.includes("_meta/friction.md"))
  assert.ok(filesInCommit.some((f) => f.startsWith("_meta/_archive/friction-2026-12-09")))

  // Verify remaining live friction file still has the unrelated entry untouched
  const remainingLive = await fs.readFile(path.join(deskRoot, "_meta", "friction.md"), "utf8")
  assert.ok(remainingLive.includes("Unrelated open entry"))
  assert.equal(remainingLive.includes("commit_unknown snag 1"), false)
})

test("autonomous drain authorization enforces trusted opt-in, explicit opt-out, and headless evaluator refusal", async () => {
  const { deskRoot } = await mkGitDesk("desk-auto-auth-")
  const baseEnv = await mkMachineEnv()
  const unattendedEnv = { ...baseEnv, CLAUDE_CODE_SESSION_ATTENDED: "0" }

  await openImprovement({ deskRoot, personPrefix: "", key: cardKey("friction_candidate", FP1), source: "friction_candidate", evidence: [`fingerprint:${FP1}`], plugin: "desk", signal: null, now: RECENT })
  await openImprovement({ deskRoot, personPrefix: "", key: cardKey("friction_candidate", FP2), source: "friction_candidate", evidence: [`fingerprint:${FP2}`], plugin: "desk", signal: null, now: RECENT })

  // 1. Self-asserting autonomous: true with NO desk opt-in and NO DESK_AUTONOMOUS_DRAIN -> MUST REFUSE!
  const selfAsserted = await improvement_next({ deskRoot, input: { autonomous: true }, env: unattendedEnv, now: NOW, schedulePush: () => {} })
  assert.equal(selfAsserted.status, "noninteractive")
  assert.equal(isAutonomousDrainAuthorized({ deskRoot, env: unattendedEnv, autonomous: true }), false)

  // 2. Desk opt-in via _meta/friction-drain.json `{ "autonomous_drain": true }` + `autonomous: true` -> ALLOWED!
  await fs.writeFile(path.join(deskRoot, "_meta", "friction-drain.json"), JSON.stringify({ autonomous_drain: true, min_cluster_size: 2 }), "utf8")
  assert.equal(readDrainConfig({ deskRoot }).thresholds.min_cluster_size, 2)
  // Without autonomous: true (and no env var) on opted-in desk -> still refuses
  assert.equal((await improvement_next({ deskRoot, input: {}, env: unattendedEnv, now: NOW, schedulePush: () => {} })).status, "noninteractive")
  // With autonomous: true -> claims!
  const optedIn = await improvement_next({ deskRoot, input: { autonomous: true }, env: unattendedEnv, now: NOW, schedulePush: () => {} })
  assert.equal(optedIn.status, "claimed")
  await improvement_update({ deskRoot, input: { key: optedIn.card.key, claim_id: optedIn.claim_id, state: "open" }, schedulePush: () => {} })

  // 3. Maintenance env DESK_AUTONOMOUS_DRAIN=1 -> ALLOWED without desk config!
  await fs.unlink(path.join(deskRoot, "_meta", "friction-drain.json"))
  const viaEnv = await improvement_next({ deskRoot, input: { autonomous: true }, env: { ...unattendedEnv, DESK_AUTONOMOUS_DRAIN: "1" }, now: NOW, schedulePush: () => {} })
  assert.equal(viaEnv.status, "claimed")
  await improvement_update({ deskRoot, input: { key: viaEnv.card.key, claim_id: viaEnv.claim_id, state: "open" }, schedulePush: () => {} })

  // 4. Explicit desk opt-out `{ "autonomous_drain": false }` WINS over DESK_AUTONOMOUS_DRAIN=1 and autonomous: true!
  await fs.writeFile(path.join(deskRoot, "_meta", "friction-drain.json"), JSON.stringify({ autonomous_drain: false }), "utf8")
  const optedOut = await improvement_next({ deskRoot, input: { autonomous: true }, env: { ...unattendedEnv, DESK_AUTONOMOUS_DRAIN: "1" }, now: NOW, schedulePush: () => {} })
  assert.equal(optedOut.status, "noninteractive")

  // 5. DESK_FACTORY_HEADLESS=1 ALWAYS REFUSES even with desk opt-in + DESK_AUTONOMOUS_DRAIN=1!
  await fs.writeFile(path.join(deskRoot, "_meta", "friction-drain.json"), JSON.stringify({ autonomous_drain: true }), "utf8")
  const headless = await improvement_next({ deskRoot, input: { autonomous: true }, env: { ...unattendedEnv, DESK_AUTONOMOUS_DRAIN: "1", DESK_FACTORY_HEADLESS: "1" }, now: NOW, schedulePush: () => {} })
  assert.equal(headless.status, "noninteractive")
  const toolRefused = await callTool({ deskRoot, name: "friction_rollup", input: {}, env: { DESK_FACTORY_HEADLESS: "1" } })
  assert.equal(toolRefused.isError, true)
  assert.equal(JSON.parse(toolRefused.content[0].text).code, "headless_session")
})

test("entry-only cluster archiving works atomically and refuses card-bearing clusters or missing apply/resolution", async () => {
  const { deskRoot, git } = await mkGitDesk("desk-entry-only-")
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), [
    "## 2026-12-09 — idle-proxy memory leak 1\n**What happened**: idle-proxy rss climbed.\n**Status**: open.",
    "## 2026-12-09 — idle-proxy memory leak 2\n**What happened**: idle-proxy oom hit.\n**Status**: open.",
    "## 2026-12-09 — idle-proxy memory leak 3\n**What happened**: idle-proxy respawned.\n**Status**: open.",
  ].join("\n\n---\n\n"), "utf8")
  git("add", "_meta/friction.md")
  git("commit", "-q", "-m", "seed entry-only cluster")

  // Validation guards
  const noReconcile = await friction_rollup({ deskRoot, input: { apply: true }, now: NOW })
  assert.equal(noReconcile.status, "refused")
  assert.equal(noReconcile.code, "apply_requires_reconcile")

  const noApply = await friction_rollup({ deskRoot, input: { archive_cluster: "desk:mcp-footprint", resolution: PR_URL }, now: NOW })
  assert.equal(noApply.status, "refused")
  assert.equal(noApply.code, "archive_requires_apply")

  // Archive entry-only cluster cleanly
  const archived = await friction_rollup({
    deskRoot,
    input: { apply: true, archive_cluster: "desk:mcp-footprint", resolution: `landed in ${PR_URL}` },
    now: NOW,
    schedulePush: () => {},
  })
  assert.equal(archived.status, "ok")
  assert.equal(archived.archived_cluster.archived_entries, 3)
  assert.equal(archived.archived_cluster.commit, "committed")

  // Rollup now shows 0 open items and drain_due: false
  const after = await friction_rollup({ deskRoot, input: {}, now: NOW })
  assert.equal(after.totals.total_open, 0)
  assert.equal(after.drain_due, false)

  // Card-bearing cluster is refused by archive_cluster
  await openImprovement({ deskRoot, personPrefix: "", key: cardKey("friction_candidate", FP5), source: "friction_candidate", evidence: [`fingerprint:${FP5}`], plugin: "desk", signal: null, now: RECENT })
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), `## 2026-12-09 — commit_unknown card\nImprovement card key: \`friction_candidate:${FP5}\`.\n**Status**: open.\n`, "utf8")
  const hasCards = await friction_rollup({
    deskRoot,
    input: { apply: true, archive_cluster: "desk:git-sync", resolution: PR_URL },
    now: NOW,
  })
  assert.equal(hasCards.status, "refused")
  assert.equal(hasCards.code, "cluster_has_cards")
})

test("desk_status reports cheap offline friction_backlog (full + compact) and handles unreadable folders truthfully", async () => {
  const { deskRoot } = await mkGitDesk("desk-status-backlog-")

  // Clean desk -> drain_due: false
  const cleanFull = await desk_status({ deskRoot })
  assert.deepEqual(cleanFull.friction_backlog, { open_cards: 0, open_entries: 0, clusters_ready: 0, drain_due: false })
  const cleanCompact = compactStatus(cleanFull)
  assert.deepEqual(cleanCompact.friction_backlog, { open_cards: 0, clusters_ready: 0, drain_due: false })
  assert.ok(JSON.stringify(cleanCompact).length < 800, "compact status stays well under 800 bytes")

  // Populate 3 open git-sync cards -> drain_due: true offline!
  for (const fp of [FP1, FP2, FP3]) {
    await openImprovement({ deskRoot, personPrefix: "", key: cardKey("friction_candidate", fp), source: "friction_candidate", evidence: [`fingerprint:${fp}`], plugin: "desk", signal: "tool_failures", now: RECENT })
  }
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), [
    `## 2026-12-09 — commit_unknown 1\nImprovement card key: \`friction_candidate:${FP1}\`.\n**Status**: open.`,
    `## 2026-12-09 — commit_unknown 2\nImprovement card key: \`friction_candidate:${FP2}\`.\n**Status**: open.`,
    `## 2026-12-09 — commit_unknown 3\nImprovement card key: \`friction_candidate:${FP3}\`.\n**Status**: open.`,
  ].join("\n\n---\n\n"), "utf8")

  const busyFull = await desk_status({ deskRoot })
  assert.equal(busyFull.friction_backlog.open_cards, 3)
  assert.equal(busyFull.friction_backlog.clusters_ready, 1)
  assert.equal(busyFull.friction_backlog.drain_due, true)
  const busyCompact = compactStatus(busyFull)
  assert.deepEqual(busyCompact.friction_backlog, { open_cards: 3, clusters_ready: 1, drain_due: true })

  // Unreadable _meta/improvement folder -> reports unavailable, NEVER falsely drain_due: false!
  const brokenDesk = await mkTempRoot("desk-broken-backlog-")
  await fs.mkdir(path.join(brokenDesk, "_meta"), { recursive: true })
  await fs.writeFile(path.join(brokenDesk, "_meta", "improvement"), "not a directory", "utf8")
  const unavailable = await frictionBacklogSummary({ deskRoot: brokenDesk })
  assert.deepEqual(unavailable, { status: "unavailable" })
  assert.deepEqual(compactStatus({ ...cleanFull, friction_backlog: unavailable }).friction_backlog, { status: "unavailable" })
})

test("full end-to-end autonomous drain flow via server.callTool moves desk_status from drain_due true to false", async () => {
  const { deskRoot, git } = await mkGitDesk("desk-e2e-drain-")
  const env = { ...(await mkMachineEnv()), CLAUDE_CODE_SESSION_ATTENDED: "0", DESK_AUTONOMOUS_DRAIN: "1" }

  for (const fp of [FP1, FP2, FP3]) {
    await openImprovement({ deskRoot, personPrefix: "", key: cardKey("friction_candidate", fp), source: "friction_candidate", evidence: [`fingerprint:${fp}`], plugin: "desk", signal: null, now: RECENT })
  }
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), [
    `## 2026-12-09 — commit_unknown A\nImprovement card key: \`friction_candidate:${FP1}\`.\n**Status**: open.`,
    `## 2026-12-09 — commit_unknown B\nImprovement card key: \`friction_candidate:${FP2}\`.\n**Status**: open.`,
    `## 2026-12-09 — commit_unknown C\nImprovement card key: \`friction_candidate:${FP3}\`.\n**Status**: open.`,
  ].join("\n\n---\n\n"), "utf8")
  git("add", "_meta")
  git("commit", "-q", "-m", "seed e2e backlog")

  const parse = (res) => {
    assert.equal(res.isError, undefined, res.content?.[0]?.text)
    return JSON.parse(res.content[0].text)
  }

  // 1. desk_status signals drain_due: true
  const statusBefore = parse(await callTool({ deskRoot, name: "desk_status", input: {}, env }))
  assert.equal(statusBefore.friction_backlog.drain_due, true)

  // 2. friction_rollup finds the ready cluster
  const rollup = parse(await callTool({ deskRoot, name: "friction_rollup", input: {}, env }))
  assert.equal(rollup.drain_due, true)
  const top = rollup.ready_clusters[0]
  assert.equal(top.cluster_id, "desk:git-sync")

  // 3. improvement_next claims the cluster autonomously
  const claimed = parse(await callTool({ deskRoot, name: "improvement_next", input: { autonomous: true, cluster_id: top.cluster_id }, env }))
  assert.equal(claimed.status, "claimed")

  // 4. improvement_update ships all 3 cards + archives friction entries in ONE commit
  const shipped = parse(await callTool({
    deskRoot,
    name: "improvement_update",
    input: { key: claimed.card.key, claim_id: claimed.claim_id, card_keys: top.card_keys, countermeasure: PR_URL, archive_friction: true },
    env,
  }))
  assert.equal(shipped.status, "updated")
  assert.equal(shipped.updated_keys.length, 3)
  assert.equal(shipped.archived_entries, 3)

  // 5. desk_status now reports drain_due: false
  const statusAfter = parse(await callTool({ deskRoot, name: "desk_status", input: {}, env }))
  assert.equal(statusAfter.friction_backlog.drain_due, false)
  assert.equal(statusAfter.friction_backlog.open_cards, 0)
})

test("reconcile apply never clobbers a dirty friction file and generic token clustering groups external plugin snags", async () => {
  const { deskRoot, git } = await mkGitDesk("desk-dirty-and-ext-")

  // Seed a committed friction file with a closed shepherd issue, then leave an uncommitted local edit in it
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), "## 2026-12-08 — Shepherd placement timeout\nSee https://github.com/ourostack/shepherd/issues/77.\n**Status**: open.\n", "utf8")
  git("add", "_meta/friction.md")
  git("commit", "-q", "-m", "seed shepherd friction")
  const dirtyText = await fs.readFile(path.join(deskRoot, "_meta", "friction.md"), "utf8") + "\n---\n\n## 2026-12-09 — Uncommitted note\n**Status**: open.\n"
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), dirtyText, "utf8")

  const dirtyRun = await friction_rollup({
    deskRoot,
    input: { reconcile: true, apply: true },
    now: NOW,
    graphqlRunner: async () => ({
      ok: true,
      data: { repository: { i0: { __typename: "Issue", number: 77, state: "CLOSED", stateReason: "COMPLETED", url: "https://github.com/ourostack/shepherd/issues/77", closedAt: "2026-12-09T00:00:00Z", closedByPullRequestsReferences: { nodes: [] } } } },
    }),
  })
  assert.equal(dirtyRun.status, "ok")
  assert.equal(dirtyRun.applied.archived_entries, 0, "dirty file must not be overwritten")
  assert.equal(dirtyRun.applied.commit, "dirty_friction_file")
  assert.equal(await fs.readFile(path.join(deskRoot, "_meta", "friction.md"), "utf8"), dirtyText)

  // Generic external-plugin token clustering (no hardcoded subsystem detector)
  const extDesk = await mkTempRoot("desk-ext-cluster-")
  await fs.mkdir(path.join(extDesk, "_meta"), { recursive: true })
  await fs.writeFile(path.join(extDesk, "_meta", "friction.md"), [
    "## 2026-12-09 — Calendar pagination cursor truncated\nSystem friction: \"calendar pagination cursor truncated\"; plugin `m365crawl`, class `mcp_tool`, measure not chosen, evidence jobs none yet.\n**Status**: open.",
    "## 2026-12-09 — Calendar pagination cursor drops pages\nSystem friction: \"calendar pagination cursor drops pages\"; plugin `m365crawl`, class `mcp_tool`, measure not chosen, evidence jobs none yet.\n**Status**: open.",
    "## 2026-12-09 — Calendar pagination retry loops\nSystem friction: \"calendar pagination retry loops\"; plugin `m365crawl`, class `mcp_tool`, measure not chosen, evidence jobs none yet.\n**Status**: open.",
  ].join("\n\n---\n\n"), "utf8")
  const extRollup = await rollupFriction({ deskRoot: extDesk, now: NOW })
  assert.equal(extRollup.drain_due, true)
  assert.equal(extRollup.ready_clusters.length, 1)
  assert.equal(extRollup.ready_clusters[0].plugin, "m365crawl")
  assert.equal(extRollup.ready_clusters[0].count, 3)
})

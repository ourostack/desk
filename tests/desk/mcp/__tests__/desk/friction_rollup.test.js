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
import * as os from "node:os"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { removeTree } from "../_remove_tree.js"
import { osEnv } from "../_os_env.js"
import { callsAgainstOpenReader } from "../_open_reader.js"
import {
  archiveFrictionEntries,
  cardGithubRefs,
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
  MAX_CARD_FILES,
  readCards,
  updateCardsBatch,
} from "../../../../../plugins/desk/mcp/src/desk/improvement-cards.js"
import { isAutonomousDrainAuthorized, readDrainConfig } from "../../../../../plugins/desk/mcp/src/desk/improvement-authority.js"
import { friction_add } from "../../../../../plugins/desk/mcp/src/tools/friction.js"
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

// Every archived entry's text, in file-name order.
async function archivedText(base, folder = "_meta") {
  const archive = path.join(base, folder, "_friction", "_archive")
  return (await Promise.all((await fs.readdir(archive)).sort().map((name) => fs.readFile(path.join(archive, name), "utf8")))).join("\n")
}

async function olderLog(deskRoot, notes) {
  const file = path.join(deskRoot, "_meta", "friction.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `${notes.join("\n\n---\n\n")}\n`, "utf8")
  return file
}

const openTargets = async (deskRoot, text) => (await scanOpenFriction({ deskRoot, personPrefix: "" })).entries
  .filter((entry) => entry.raw.includes(text)).map(({ path: from, hash }) => ({ path: from, hash }))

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

test("clustering never chains loosely similar entries into one catch-all, and a passing word in the body doesn't pick the subsystem", () => {
  const nowIso = NOW.toISOString()
  const entry = (index, title, raw = title) => ({ path: "_meta/friction.md", index, hash: `k${index}`, raw, title, timestamp: nowIso, card_key: null, plugin: "setup", friction_class: "other", signal: null, error_codes: [], linked_urls: [] })
  // Each neighbour shares two tokens, but the ends share none: single linkage would chain all five together.
  const chain = clusterOpenFriction({
    entries: [
      entry(0, "keychain prompt popped dialog"),
      entry(1, "dialog popped lantern widget"),
      entry(2, "lantern widget quartz rudder"),
      entry(3, "quartz rudder pelican anvil"),
      entry(4, "pelican anvil orchid cauldron"),
      entry(5, "orchid cauldron velvet prism"),
      entry(6, "orchid cauldron velvet prism again"),
    ],
    openCards: [],
    now: NOW,
  })
  const sizes = chain.clusters.map((c) => c.count).sort((a, b) => b - a)
  assert.ok(sizes[0] <= 3, `no catch-all cluster: got sizes ${sizes.join(",")}`)
  const twins = chain.clusters.find((c) => c.friction_refs.some((r) => r.index === 6))
  assert.ok(twins.friction_refs.some((r) => r.index === 5), "near-duplicate entries still cluster together")

  // "hook" only in the narrative body: the title decides the subsystem, so it is not misfiled under hook-session.
  const body = clusterOpenFriction({
    entries: [entry(0, "Calendar pagination cursor truncated", "Calendar pagination cursor truncated. The post-merge hook fired too.")],
    openCards: [],
    now: NOW,
  })
  assert.notEqual(body.clusters[0].theme, "hook-session")
})

test("clusters form on what broke, not on host names, counts, generic verbs or words common across a large backlog", () => {
  const nowIso = NOW.toISOString()
  const entry = (index, title) => ({ path: "_meta/friction.md", index, hash: `g${index}`, raw: title, title, timestamp: nowIso, card_key: null, plugin: "setup", friction_class: "other", signal: null, error_codes: [], linked_urls: [] })
  const small = clusterOpenFriction({
    entries: [
      entry(0, "Claude Code ran two hours on a stuck lantern"),
      entry(1, "Claude Code ran two hours before quartz broke"),
      entry(2, "Copilot CLI ran two hours while pelican waited"),
    ],
    openCards: [],
    now: NOW,
  })
  assert.deepEqual(small.clusters.map((c) => c.count), [1, 1, 1], "sharing only a host, a count and a verb is no shared cause")

  // 43 unrelated entries all mention the operator's Mac and a login; two more also share a real cause.
  const filler = Array.from({ length: 43 }, (_, i) => entry(i, `mac login widget${i}`))
  const big = clusterOpenFriction({
    entries: [...filler, entry(43, "mac keychain dialog popped on login"), entry(44, "mac keychain dialog popped during probe")],
    openCards: [],
    now: NOW,
  })
  const keychain = big.clusters.find((c) => c.friction_refs.some((r) => r.index === 43))
  assert.deepEqual(keychain.friction_refs.map((r) => r.index).sort((a, b) => a - b), [43, 44])
  assert.equal(keychain.theme, "dialog-keychain")
  assert.equal(Math.max(...big.clusters.map((c) => c.count)), 2, "words common across the backlog link nothing else")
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

  // Open one older card and claim it; GitHub says its issue is closed, so reconciliation closes it all the same.
  const keyClaimed = cardKey("desk_problem", "ourostack/desk#109")
  await openImprovement({ deskRoot, personPrefix: "", key: keyClaimed, source: "desk_problem", evidence: ["issue:ourostack/desk#109"], plugin: "desk", signal: null, now: OLD })
  git("add", "_meta/improvement")
  git("commit", "-q", "-m", "seed cards")
  const liveClaimed = await improvement_next({ deskRoot, input: {}, env, now: NOW, schedulePush: () => {} })
  assert.equal(liveClaimed.status, "claimed")
  assert.equal(liveClaimed.card.key, keyClaimed)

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
  assert.deepEqual([...result.applied.closed_cards].sort(), [keyClaimed, keyClosedNoPr].sort())
  assert.equal(result.applied.archived_entries, 2, "only the 2 fully resolved entries archived; multi-link and missing stay open")
  assert.equal(result.applied.commit, "committed")
  assert.equal(pushes.length, 1)

  // Verify ALL card + friction + archive updates landed in ONE atomic Git commit!
  const changedInCommit = git("show", "--name-only", "--format=", "HEAD").trim().split("\n").filter(Boolean)
  assert.ok(changedInCommit.some((f) => f === "_meta/friction.md"))
  assert.ok(changedInCommit.some((f) => f.startsWith("_meta/_friction/_archive/")))
  assert.equal(changedInCommit.filter((f) => f.startsWith("_meta/improvement/")).length, 3)

  // Verify cards on disk
  const afterCards = Object.fromEntries((await readCards({ deskRoot, personPrefix: "" })).cards.map((c) => [c.key, c]))
  assert.equal(afterCards[keyClosedWithPr].state, "shipped")
  assert.equal(afterCards[keyClosedWithPr].countermeasure, "https://github.com/ourostack/desk/pull/150")
  assert.equal(afterCards[keyClosedNoPr].state, "closed_unverified")
  assert.equal(afterCards[keyClosedNoPr].close_reason, "reconciled")
  assert.equal(afterCards[keyStillOpen].state, "open")
  assert.equal(afterCards[keyUnmergedPr].state, "open", "closed unmerged PR must NOT resolve card")
  assert.equal(afterCards[keyClaimed].state, "closed_unverified")

  // Verify remaining live friction file still holds multi-link & missing entries untouched, and archive holds verbatim resolved entries
  const liveText = await fs.readFile(path.join(deskRoot, "_meta", "friction.md"), "utf8")
  assert.ok(liveText.includes("Multi-link entry"))
  assert.ok(liveText.includes("Missing/404 issue"))
  assert.equal(liveText.includes("Closed desk issue with PR"), false)
  assert.equal(liveText.includes("Closed shepherd issue"), false)

  const archiveText = await archivedText(deskRoot)
  assert.ok(archiveText.includes("Closed desk issue with PR"))
  assert.ok(archiveText.includes("https://github.com/ourostack/desk/pull/150"))
  assert.ok(archiveText.includes("Closed shepherd issue"))
})

test("reconcile apply archives entries whose card key names an already shipped or closed card, keeping strict evidence for entries with open links", async () => {
  const { deskRoot, git } = await mkGitDesk("desk-settled-")
  const keyShipped = cardKey("friction_candidate", FP1)
  const keyClosed = cardKey("friction_candidate", FP2)
  const keyClosedOpenLink = cardKey("friction_candidate", FP3)
  for (const k of [keyShipped, keyClosed, keyClosedOpenLink]) {
    await openImprovement({ deskRoot, personPrefix: "", key: k, source: "friction_candidate", evidence: [], plugin: "desk", signal: null, now: OLD })
  }
  const settled = await updateCardsBatch({
    deskRoot,
    personPrefix: "",
    systemReconcile: true,
    now: OLD,
    entries: [
      { key: keyShipped, patch: { state: "shipped", countermeasure: PR_URL } },
      { key: keyClosed, patch: { state: "closed_unverified", close_reason: "reconciled" } },
      { key: keyClosedOpenLink, patch: { state: "closed_unverified", close_reason: "reconciled" } },
    ],
  })
  assert.equal(settled.result, "updated")
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), [
    "## 2026-12-01 — Snag fixed by a shipped card",
    `Improvement card key: \`${keyShipped}\`.`,
    "",
    "---",
    "",
    "## 2026-12-01 — Snag closed by a triage sweep",
    `Improvement card key: \`${keyClosed}\`.`,
    "",
    "---",
    "",
    "## 2026-12-01 — Closed card but the entry's own issue is open",
    "Tracked at https://github.com/ourostack/desk/issues/301.",
    `Improvement card key: \`${keyClosedOpenLink}\`.`,
    "",
    "---",
    "",
    "## 2026-12-01 — Snag with no card",
    "Still happening.",
    "",
    "---",
    "",
    "## 2026-12-01 — Snag whose card key names no card",
    `Improvement card key: \`${cardKey("friction_candidate", FP4)}\`.`,
  ].join("\n"), "utf8")
  git("add", "_meta")
  git("commit", "-q", "-m", "seed settled cards")

  const graphqlRunner = async ({ numbers }) => ({
    ok: true,
    data: { repository: Object.fromEntries(numbers.map((num, idx) => [`i${idx}`, { __typename: "Issue", number: num, state: "OPEN", stateReason: null, url: `https://github.com/ourostack/desk/issues/${num}`, closedAt: null, closedByPullRequestsReferences: { nodes: [] } }])) },
  })

  const dry = await friction_rollup({ deskRoot, input: { reconcile: true }, now: NOW, graphqlRunner, schedulePush: () => {} })
  assert.equal(dry.status, "ok")
  assert.deepEqual(
    dry.already_resolved.map((r) => r.settled_card?.key).sort(),
    [keyClosed, keyShipped].sort(),
  )
  assert.equal(dry.totals.total_open, 3)

  const result = await friction_rollup({ deskRoot, input: { reconcile: true, apply: true }, now: NOW, graphqlRunner, schedulePush: () => {} })
  assert.equal(result.applied.archived_entries, 2)
  assert.deepEqual(result.applied.shipped_cards, [])
  assert.deepEqual(result.applied.closed_cards, [])
  const liveText = await fs.readFile(path.join(deskRoot, "_meta", "friction.md"), "utf8")
  assert.ok(liveText.includes("entry's own issue is open"))
  assert.ok(liveText.includes("Snag with no card"))
  assert.ok(liveText.includes("card key names no card"))
  assert.equal(liveText.includes("fixed by a shipped card"), false)
  assert.equal(liveText.includes("closed by a triage sweep"), false)
  const archiveText = await archivedText(deskRoot)
  assert.ok(archiveText.includes(`improvement card ${keyShipped} already shipped (${PR_URL})`))
  assert.ok(archiveText.includes(`improvement card ${keyClosed} already closed_unverified.`))
})

test("improvement_update batch-ships a whole cluster and archives matching friction entries in ONE atomic commit, and another machine is given other work first", async () => {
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

  // A refused claim still names the cluster it was for
  assert.deepEqual(await improvement_next({ deskRoot, input: { cluster_id: "desk:git-sync", session: "nope" }, env: env1, now: NOW, schedulePush: () => {} }), { status: "invalid_session", cluster_id: "desk:git-sync" })

  // Machine 1 claims the cluster via cluster_id
  const claim1 = await improvement_next({ deskRoot, input: { cluster_id: "desk:git-sync" }, env: env1, now: NOW, schedulePush: () => {} })
  assert.equal(claim1.status, "claimed")
  assert.equal(claim1.cluster.cluster_id, "desk:git-sync")
  assert.equal(claim1.cluster.card_keys.length, 3)

  // An unrelated card, opened later than the cluster's own, is what Machine 2 gets: a cluster someone is draining goes last
  const otherKey = cardKey("friction_candidate", FP4)
  await openImprovement({ deskRoot, personPrefix: "", key: otherKey, source: "friction_candidate", evidence: [`fingerprint:${FP4}`], plugin: "shepherd", signal: null, now: RECENT })
  const claim2 = await improvement_next({ deskRoot, input: {}, env: env2, now: NOW, schedulePush: () => {} })
  assert.equal(claim2.status, "claimed")
  assert.equal(claim2.card.key, otherKey)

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
  assert.equal(filesInCommit.filter((f) => f.startsWith("_meta/_friction/_archive/")).length, 3, "one file per archived entry")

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

test("entry-only cluster archiving works atomically, names the cards a cluster still holds, and needs apply", async () => {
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

  // A cluster that still holds an open card is archived, and the answer names the card and the call that closes it.
  await openImprovement({ deskRoot, personPrefix: "", key: cardKey("friction_candidate", FP5), source: "friction_candidate", evidence: [`fingerprint:${FP5}`], plugin: "desk", signal: null, now: RECENT })
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), `## 2026-12-09 — commit_unknown card\nImprovement card key: \`friction_candidate:${FP5}\`.\n**Status**: open.\n`, "utf8")
  spawnSync("git", ["-C", deskRoot, "add", "-A"])
  spawnSync("git", ["-C", deskRoot, "commit", "-qm", "seed a card"])
  const hasCards = await friction_rollup({
    deskRoot,
    input: { apply: true, archive_cluster: "desk:git-sync", resolution: PR_URL },
    now: NOW,
  })
  assert.equal(hasCards.status, "ok")
  assert.equal(hasCards.archived_cluster.archived_entries, 1)
  assert.equal("resolution_note" in hasCards, false)
  const suggested = JSON.parse(/improvement_update with (\{.*\}) if/u.exec(hasCards.cards_note)[1])
  assert.equal(suggested.key, cardKey("friction_candidate", FP5))
  assert.equal((await improvement_update({ deskRoot, input: suggested, now: NOW, schedulePush: () => {} })).status, "updated")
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

test("a scan past its file limit says how many files it did not read, in every folder, and never passes for a full count", async () => {
  const deskRoot = await mkTempRoot("desk-scan-limit-")
  for (const track of ["t1", "t2"]) {
    await fs.mkdir(path.join(deskRoot, track, "_friction"), { recursive: true })
    for (const name of ["a", "b"]) await fs.writeFile(path.join(deskRoot, track, "_friction", `${name}.md`), `## 2026-12-09 — ${track} ${name}\n**Status**: open.\n`, "utf8")
  }
  // The older shared log takes one of the two places.
  const cut = await rollupFriction({ deskRoot, now: NOW, maxFiles: 2 })
  assert.deepEqual([cut.truncated, cut.files_not_read, cut.totals.total_open], [true, 3, 1])
  assert.match(cut.summary, /3 friction file\(s\) past the limit of 2 were not read, so every count here is too low/)
  const backlog = await frictionBacklogSummary({ deskRoot, now: NOW, maxFiles: 2 })
  assert.deepEqual([backlog.truncated, backlog.files_not_read], [true, 3])
  const full = await rollupFriction({ deskRoot, now: NOW })
  assert.deepEqual([full.truncated, full.files_not_read, full.warnings, full.totals.total_open], [undefined, undefined, undefined, 4])
})

test("a scan past the improvement card limit says how many cards it did not read", async () => {
  const deskRoot = await mkTempRoot("desk-card-limit-")
  const cards = path.join(deskRoot, "_meta", "improvement")
  await fs.mkdir(cards, { recursive: true })
  await Promise.all(Array.from({ length: MAX_CARD_FILES + 2 }, (_, index) => fs.writeFile(path.join(cards, `${index}.txt`), "")))
  const cut = await rollupFriction({ deskRoot, now: NOW })
  assert.deepEqual([cut.truncated, cut.files_not_read, cut.cards_not_read], [true, 0, 2])
  assert.match(cut.summary, /2 improvement card file\(s\) past the limit of 2000 were not read/)
  assert.equal((await frictionBacklogSummary({ deskRoot, now: NOW })).cards_not_read, 2)
})

test("coverage edge cases: authority config fallbacks, friction_rollup input validation, and updateCardsBatch invariants", async () => {
  const { deskRoot, git } = await mkGitDesk("desk-edges-")
  const env = await mkMachineEnv("desk-edges-m1-")

  // 1. improvement-authority: invalid deskRoot/personPrefix, non-object JSON, and factory.json fallback
  assert.equal(readDrainConfig({ deskRoot: "relative" }).autonomous_drain, null)
  assert.equal(readDrainConfig({ deskRoot, personPrefix: "../bad" }).autonomous_drain, null)
  await fs.writeFile(path.join(deskRoot, "_meta", "friction-drain.json"), "[]", "utf8")
  assert.equal(readDrainConfig({ deskRoot }).autonomous_drain, null)
  await fs.writeFile(path.join(deskRoot, "_meta", "factory.json"), JSON.stringify({ autonomous_drain: true }), "utf8")
  assert.equal(readDrainConfig({ deskRoot }).autonomous_drain, true)
  assert.equal(isAutonomousDrainAuthorized({ deskRoot, env: {}, autonomous: true }), true)
  await fs.unlink(path.join(deskRoot, "_meta", "friction-drain.json"))
  await fs.unlink(path.join(deskRoot, "_meta", "factory.json"))

  // 2. friction_rollup input validation throws coded AX errors
  await assert.rejects(() => friction_rollup({ deskRoot, input: { reconcile: "yes" } }), { code: "friction_rollup_invalid_flag" })
  await assert.rejects(() => friction_rollup({ deskRoot, input: { min_cluster_size: 0 } }), { code: "friction_rollup_invalid_number" })
  await assert.rejects(() => friction_rollup({ deskRoot, input: { min_cluster_size: 101 } }), { code: "friction_rollup_invalid_number" })
  await assert.rejects(() => friction_rollup({ deskRoot, input: { min_cluster_size: 1.5 } }), { code: "friction_rollup_invalid_number" })
  await assert.rejects(() => friction_rollup({ deskRoot, input: { archive_cluster: "   " } }), { code: "friction_rollup_invalid_archive_cluster" })
  await assert.rejects(() => friction_rollup({ deskRoot, input: { resolution: 5 } }), { code: "friction_rollup_invalid_resolution" })
  assert.equal((await friction_rollup({ deskRoot, input: undefined, now: NOW })).status, "ok")

  // 4. updateCardsBatch edge cases (systemReconcile and curator batch mode)
  assert.equal((await updateCardsBatch({ deskRoot: "relative", personPrefix: "", systemReconcile: true, entries: [], now: NOW })).result, "invalid_location")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", systemReconcile: true, entries: [], now: NOW })).result, "invalid_patch")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", systemReconcile: true, entries: [{ key: "bad", patch: {} }], now: NOW })).result, "invalid_source")

  const k1 = cardKey("friction_candidate", FP1)
  const k2 = cardKey("friction_candidate", FP2)
  const k3 = cardKey("friction_candidate", FP3)
  await openImprovement({ deskRoot, personPrefix: "", key: k1, source: "friction_candidate", evidence: [`fingerprint:${FP1}`], plugin: "desk", signal: null, now: RECENT })
  await openImprovement({ deskRoot, personPrefix: "", key: k2, source: "friction_candidate", evidence: [`fingerprint:${FP2}`], plugin: "desk", signal: null, now: RECENT })
  await openImprovement({ deskRoot, personPrefix: "", key: k3, source: "friction_candidate", evidence: [`fingerprint:${FP3}`], plugin: "desk", signal: null, now: RECENT })

  // systemReconcile skips missing + checks invalid patch/state + returns no_change when nothing matched
  const missingOnly = await updateCardsBatch({ deskRoot, personPrefix: "", systemReconcile: true, entries: [{ key: cardKey("friction_candidate", FP4), patch: { state: "closed_unverified", close_reason: "reconciled" } }], now: NOW })
  assert.equal(missingOnly.result, "no_change")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", systemReconcile: true, entries: [{ key: k1, patch: { state: "open" } }], now: NOW })).result, "invalid_patch")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", systemReconcile: true, entries: [{ key: k1, patch: { state: "shipped" } }], now: NOW })).result, "missing_countermeasure")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", systemReconcile: true, entries: [{ key: k1, patch: { state: "closed_unverified" } }], now: NOW })).result, "missing_close_reason")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", systemReconcile: true, entries: [{ key: k1, patch: { unknown: 1 } }], now: NOW })).result, "unknown_field")

  // Close k3 via systemReconcile, then re-run to hit the already_closed_unverified skip
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", systemReconcile: true, entries: [{ key: k3, patch: { state: "closed_unverified", close_reason: "reconciled" } }], now: NOW })).result, "updated")
  const claim1 = await improvement_next({ deskRoot, input: {}, env, now: NOW, schedulePush: () => {} })
  const skipRun = await updateCardsBatch({
    deskRoot, personPrefix: "", systemReconcile: true,
    entries: [
      { key: k3, patch: { state: "closed_unverified", close_reason: "reconciled" } },
    ],
    now: NOW,
  })
  assert.equal(skipRun.result, "no_change")
  assert.deepEqual(skipRun.skipped.map((s) => s.reason), ["already_closed_unverified"])

  // Curator updateCardsBatch validation guards
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", systemReconcile: true, entries: [null], now: NOW })).result, "invalid_source")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", leadKey: "bad", keys: [], patch: { state: "shipped" }, now: NOW })).result, "invalid_source")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", leadKey: "bad", keys: [], patch: { state: "shipped", countermeasure: PR_URL }, now: NOW })).result, "invalid_source")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", leadKey: k1, keys: Array.from({ length: 55 }, (_, i) => cardKey("andon", `a/b#${i + 1}`)), patch: { state: "shipped", countermeasure: PR_URL }, now: NOW })).result, "invalid_patch")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", leadKey: k1, keys: ["bad"], patch: { state: "shipped", countermeasure: PR_URL }, now: NOW })).result, "invalid_source")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", leadKey: k1, keys: [], patch: { state: "open" }, now: NOW })).result, "invalid_patch")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", leadKey: cardKey("friction_candidate", FP5), keys: [], patch: { state: "shipped", countermeasure: PR_URL }, now: NOW })).result, "not_found")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", leadKey: claim1.card.key, keys: [], patch: { state: "shipped", countermeasure: "not-a-url" }, now: NOW })).result, "invalid_countermeasure")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", leadKey: claim1.card.key, keys: [], patch: { state: "shipped" }, now: NOW })).result, "missing_countermeasure")
  assert.equal((await updateCardsBatch({ deskRoot, personPrefix: "", leadKey: claim1.card.key, keys: [cardKey("friction_candidate", FP5)], patch: { state: "shipped", countermeasure: PR_URL }, now: NOW })).result, "not_found")

  // Curator batch close via improvement_update WITHOUT archive_friction (also skipping already closed k3!)
  const otherOpen = claim1.card.key === k1 ? k2 : k1
  assert.equal((await improvement_update({ deskRoot, input: { key: claim1.card.key, claim_id: claim1.claim_id, archive_friction: "yes", state: "closed_unverified", close_reason: "duplicate" } })).result, "invalid_patch")
  assert.equal((await improvement_update({ deskRoot, input: { key: claim1.card.key, claim_id: claim1.claim_id, card_keys: [123], state: "closed_unverified", close_reason: "duplicate" } })).result, "invalid_patch")
  assert.equal((await improvement_update({ deskRoot, input: { key: claim1.card.key, claim_id: claim1.claim_id, card_keys: [otherOpen], state: "open" } })).result, "invalid_patch")
  assert.equal((await improvement_update({ deskRoot, input: { key: claim1.card.key, claim_id: claim1.claim_id, archive_friction: true, state: "open" } })).result, "invalid_patch")

  // Refusal path without archive_friction
  const refBatch = await improvement_update({ deskRoot, input: { key: claim1.card.key, claim_id: claim1.claim_id, card_keys: [cardKey("friction_candidate", FP5)], state: "closed_unverified", close_reason: "duplicate" }, now: NOW, schedulePush: () => {} })
  assert.equal(refBatch.status, "refused")
  assert.equal(refBatch.result, "not_found")
  assert.equal(refBatch.key, cardKey("friction_candidate", FP5))
  const refArchive = await improvement_update({
    deskRoot,
    input: { key: claim1.card.key, claim_id: claim1.claim_id, card_keys: [cardKey("friction_candidate", FP5)], countermeasure: PR_URL, archive_friction: true },
    now: NOW,
    schedulePush: () => {},
  })
  assert.deepEqual(refArchive, { status: "refused", result: "not_found", key: cardKey("friction_candidate", FP5) })

  const searchHits = []
  const search = { noteChange: (p) => searchHits.push(p) }
  const closedBatch = await improvement_update({
    deskRoot,
    input: { key: claim1.card.key, claim_id: claim1.claim_id, card_keys: [otherOpen, k3], state: "closed_unverified", close_reason: "duplicate" },
    search,
    now: NOW,
    schedulePush: () => {},
  })
  assert.equal(closedBatch.status, "updated")
  assert.equal(closedBatch.state, "closed_unverified")
  assert.equal(closedBatch.updated_keys.length, 2)
  assert.equal(closedBatch.skipped_keys.length, 1)
  assert.equal(searchHits.length, 2)

  // improvement_next cluster_id not found on empty desk & non-empty desk
  const noneOnEmpty = await improvement_next({ deskRoot, input: { cluster_id: "desk:nope" }, env, now: NOW, schedulePush: () => {} })
  assert.equal(noneOnEmpty.status, "none_open")
  assert.equal(noneOnEmpty.cluster_id, "desk:nope")
  await openImprovement({ deskRoot, personPrefix: "", key: cardKey("friction_candidate", FP4), source: "friction_candidate", evidence: [`fingerprint:${FP4}`], plugin: "desk", signal: null, now: RECENT })
  const noneMissingCluster = await improvement_next({ deskRoot, input: { cluster_id: "desk:nope" }, env, now: NOW, schedulePush: () => {} })
  assert.equal(noneMissingCluster.status, "none_open")

  // archive_friction: true with 0 matching friction entries + non-git desk + dirty friction file + commit failure + close status line
  const c4 = await improvement_next({ deskRoot, input: {}, env, now: NOW, schedulePush: () => {} })
  const noMatchArchive = await improvement_update({
    deskRoot,
    input: { key: c4.card.key, claim_id: c4.claim_id, state: "closed_unverified", close_reason: "wont_fix", archive_friction: true },
    now: NOW,
    schedulePush: () => {},
  })
  assert.equal(noMatchArchive.status, "updated")
  assert.equal(noMatchArchive.archived_entries, 0)

  // Dirty friction file during improvement_update(archive_friction: true) still commits cards and reports friction_archive
  const kDirty = cardKey("desk_problem", "ourostack/desk#555")
  await openImprovement({ deskRoot, personPrefix: "", key: kDirty, source: "desk_problem", evidence: ["issue:ourostack/desk#555"], plugin: "desk", signal: null, now: RECENT })
  await fs.writeFile(path.join(deskRoot, "_meta", "friction.md"), "## 2026-12-09 — Problem 555\nSee https://github.com/ourostack/desk/issues/555.\n**Status**: open.\n", "utf8")
  git("add", "_meta")
  git("commit", "-q", "-m", "seed 555")
  await fs.appendFile(path.join(deskRoot, "_meta", "friction.md"), "\nUncommitted edit\n", "utf8")
  const c5 = await improvement_next({ deskRoot, input: {}, env, now: NOW, schedulePush: () => {} })
  const dirtyArchiveUpd = await improvement_update({
    deskRoot,
    input: { key: c5.card.key, claim_id: c5.claim_id, countermeasure: PR_URL, archive_friction: true },
    now: NOW,
    schedulePush: () => {},
  })
  assert.equal(dirtyArchiveUpd.status, "updated")
  assert.equal(dirtyArchiveUpd.friction_archive, "dirty_friction_file")

  // Non-git desk + commit failure on improvement_update(archive_friction: true)
  const nonGit = await mkTempRoot("desk-nongit-")
  await openImprovement({ deskRoot: nonGit, personPrefix: "", key: kDirty, source: "desk_problem", evidence: ["issue:ourostack/desk#555"], plugin: "desk", signal: null, now: RECENT })
  const c6 = await improvement_next({ deskRoot: nonGit, input: {}, env, now: NOW, schedulePush: () => {} })
  const nonGitUpd = await improvement_update({
    deskRoot: nonGit,
    input: { key: c6.card.key, claim_id: c6.claim_id, countermeasure: PR_URL, archive_friction: true },
    now: NOW,
    schedulePush: () => {},
  })
  assert.equal(nonGitUpd.commit, "not_git")

  // Commit failure path when archiving friction in improvement_update
  await openImprovement({ deskRoot: nonGit, personPrefix: "", key: k1, source: "friction_candidate", evidence: [`fingerprint:${FP1}`], plugin: "desk", signal: null, now: RECENT })
  await fs.writeFile(path.join(nonGit, "_meta", "friction.md"), `## 2026-12-09 — k1 note\nImprovement card key: \`${k1}\`.\n**Status**: open.\n`, "utf8")
  const c7 = await improvement_next({ deskRoot: nonGit, input: {}, env, now: NOW, schedulePush: () => {} })
  const failGit = (_cmd, args) => {
    const rest = args.slice(2)
    if (rest[0] === "rev-parse") return { status: 0, stdout: "true\n", stderr: "" }
    if (rest[0] === "diff" && rest.includes("--quiet")) return { status: 1, stdout: "", stderr: "" }
    if (rest[0] === "status" || rest[0] === "diff" || rest[0] === "ls-files") return { status: 0, stdout: "", stderr: "" }
    if (rest[0] === "add") return { status: 0, stdout: "", stderr: "" }
    if (rest[0] === "commit") return { status: 1, stdout: "", stderr: "boom" }
    return { status: 0, stdout: "", stderr: "" }
  }
  const failUpd = await improvement_update({
    deskRoot: nonGit,
    input: { key: c7.card.key, claim_id: c7.claim_id, countermeasure: PR_URL, archive_friction: true, card_keys: [k1, kDirty] },
    now: NOW,
    spawnGit: failGit,
    schedulePush: () => {},
  })
  assert.equal(failUpd.commit, "commit_failed")
  assert.equal(failUpd.skipped_keys.length, 1)

  // Also test commitCardsOnly commit failure (0 matching friction entries + failing git)
  await openImprovement({ deskRoot: nonGit, personPrefix: "", key: k2, source: "friction_candidate", evidence: [`fingerprint:${FP2}`], plugin: "desk", signal: null, now: RECENT })
  const c8 = await improvement_next({ deskRoot: nonGit, input: {}, env, now: NOW, schedulePush: () => {} })
  const failNoMatch = await improvement_update({
    deskRoot: nonGit,
    input: { key: c8.card.key, claim_id: c8.claim_id, countermeasure: PR_URL, archive_friction: true },
    now: NOW,
    spawnGit: failGit,
    schedulePush: () => {},
  })
  assert.equal(failNoMatch.commit, "commit_failed")
})

test("friction-rollup core edge cases: parser formats, scan limits/skips/abort, defaultGraphqlRunner responses, clustering sources, and archive edge paths", async () => {
  // 1. parseFrictionMarkdown: fenced code with --- and ## inside, Desk error, Issue for, Kaizen card for, no status, CRLF, ISO timestamp, bad date, unknown repo
  const parsed = parseFrictionMarkdown([
    "<!-- desk-friction:v2 theme=misc -->",
    "",
    "# Friction Title",
    "Intro paragraph",
    "---",
    "Plain entry with Desk error desk_push_blocked and 2026-12-08T10:00:00Z",
    "```",
    "---",
    "## Not a heading",
    "```",
    "---",
    "Issue for \"Shepherd snag\" on ourostack/shepherd: filed at https://github.com/ourostack/shepherd/issues/9",
    "---",
    "Issue for \"External repo snag\" on octo/custom: filed at https://github.com/octo/custom/issues/3",
    "---",
    "Kaizen card for \"Kaizen title\": filed at https://github.com/ourostack/factory/issues/4",
    "---",
    "## ",
    "   ",
    "---",
    "## 2026-99-99 — Invalid date falls back to mtime",
    "Body with no status line",
  ].join("\r\n"), { filePath: "track/_friction/2026-12-07-misc.md", fileMtimeIso: "2026-12-06T00:00:00.000Z", track: "track" })
  assert.equal(parsed.entries.length, 6)
  assert.equal(parsed.entries[0].error_codes.includes("desk_push_blocked"), true)
  assert.equal(parsed.entries[1].plugin, "shepherd")
  assert.equal(parsed.entries[2].plugin, "octo/custom")
  assert.equal(parsed.entries[3].title, "Kaizen title")
  assert.equal(parsed.entries[4].title, "Untitled friction")
  assert.equal(parsed.entries[5].timestamp, "2026-12-06T00:00:00.000Z")

  // cardGithubRefs with kaizen_url + countermeasure + pr pointer
  const refs = cardGithubRefs({
    key: "friction_candidate:" + FP1,
    kaizen_url: "https://github.com/ourostack/factory/issues/12",
    countermeasure: "https://github.com/ourostack/desk/pull/88",
    evidence: ["pr:ourostack/desk#89", "job:0123456789abcdef0123456789abcdef"],
  })
  assert.equal(refs.length, 3)

  // 2. scanOpenFriction edge cases: invalid location, abort, symlink, dir named .md, oversized file, maxFiles truncation
  assert.equal((await scanOpenFriction({ deskRoot: "relative" })).unreadable, true)
  assert.equal((await scanOpenFriction({ deskRoot: os.tmpdir(), personPrefix: "../elsewhere" })).unreadable, true)
  const controller = new AbortController()
  controller.abort()
  assert.equal((await scanOpenFriction({ deskRoot: await mkTempRoot("desk-abort-"), signal: controller.signal })).unreadable, true)

  const scanRoot = await mkTempRoot("desk-scan-edges-")
  await fs.mkdir(path.join(scanRoot, "t1", "_friction", "subdir.md"), { recursive: true })
  await fs.mkdir(path.join(scanRoot, "t2"), { recursive: true })
  await fs.mkdir(path.join(scanRoot, "t_no_friction"), { recursive: true })
  await fs.writeFile(path.join(scanRoot, "t2", "_friction"), "not a dir", "utf8")
  await fs.writeFile(path.join(scanRoot, "t1", "_friction", "a.md"), "entry a\n", "utf8")
  await fs.writeFile(path.join(scanRoot, "t1", "_friction", "b.md"), "x".repeat(500), "utf8")
  await fs.writeFile(path.join(scanRoot, "t1", "_friction", "c.md"), "entry c\n", "utf8")
  try {
    await fs.symlink(path.join(scanRoot, "t1", "_friction", "a.md"), path.join(scanRoot, "t1", "_friction", "link.md"))
    await fs.symlink(path.join(scanRoot, "t1", "_friction", "a.md"), path.join(scanRoot, "_meta_sym"))
  } catch {
    // symlink may be unavailable on restricted filesystems
  }
  const truncatedScan = await scanOpenFriction({ deskRoot: scanRoot, maxFiles: 2, maxFileBytes: 100 })
  assert.equal(truncatedScan.truncated, true)
  assert.equal(truncatedScan.files_not_read, 2)
  const sizeScan = await scanOpenFriction({ deskRoot: scanRoot, maxFiles: 10, maxFileBytes: 100 })
  assert.ok(sizeScan.skipped.not_regular >= 1)
  assert.ok(sizeScan.skipped.too_large >= 1)
  // Abort mid-track loop
  const abort2 = new AbortController()
  await fs.mkdir(path.join(scanRoot, "t3", "_friction"), { recursive: true })
  abort2.abort()
  assert.equal((await scanOpenFriction({ deskRoot: scanRoot, signal: abort2.signal })).unreadable, true)

  // 3. defaultGraphqlRunner via runGh seam: gh_missing, timeout, non-zero with partial JSON, non-zero fail, invalid JSON, valid JSON with PR merged/open/closed + unknown typename + runner throwing
  const sampleRef = [{ id: "ourostack/desk#1", owner: "ourostack", repo: "desk", fullRepo: "ourostack/desk", kind: "pull", number: 1, url: "https://github.com/ourostack/desk/pull/1" }]
  assert.equal((await reconcileGithubRefs(sampleRef, { runGh: async () => ({ spawnError: "ENOENT" }) })).errors[0].code, "gh_missing")
  assert.equal((await reconcileGithubRefs(sampleRef, { runGh: async () => ({ timedOut: true }) })).errors[0].code, "timeout")
  assert.equal((await reconcileGithubRefs(sampleRef, { runGh: async () => ({ code: 1, stdout: "not json" }) })).errors[0].code, "gh_failed")
  assert.equal((await reconcileGithubRefs(sampleRef, { runGh: async () => ({ code: 0, stdout: "not json" }) })).errors[0].code, "unexpected_answer")
  assert.equal((await reconcileGithubRefs(sampleRef, { runGh: async () => ({ code: 0, stdout: "null" }) })).errors[0].code, "unexpected_answer")
  // A spent rate limit is named, and no further repo is queried, so the reset is not pushed back
  const limitCalls = []
  const limited = await reconcileGithubRefs([
    ...sampleRef,
    { id: "ourostack/friends#2", owner: "ourostack", repo: "friends", fullRepo: "ourostack/friends", kind: "pull", number: 2, url: "https://github.com/ourostack/friends/pull/2" },
  ], {
    runGh: async (args) => {
      limitCalls.push(args)
      return { code: 1, stdout: JSON.stringify({ errors: [{ type: "RATE_LIMIT", code: "graphql_rate_limit", message: "API rate limit already exceeded for user ID 1." }] }), stderr: "gh: API rate limit already exceeded for user ID 1.\n" }
    },
  })
  assert.deepEqual(limited.errors, [{ repo: "ourostack/desk", code: "rate_limited" }, { repo: "ourostack/friends", code: "rate_limited" }])
  assert.equal(limitCalls.length, 1)
  assert.equal(limited.queries_run, 1)
  assert.equal(limited.states.get("ourostack/friends#2").state, "unknown")
  assert.equal((await reconcileGithubRefs(sampleRef, { runGh: async () => ({ code: 1, stdout: "", stderr: "gh: You have exceeded a secondary rate limit.\n" }) })).errors[0].code, "rate_limited")
  // A repository this sign-in cannot see is named, and the next repo is still asked
  const unseen = await reconcileGithubRefs([
    { id: "other-org/private#1", owner: "other-org", repo: "private", fullRepo: "other-org/private", kind: "issue", number: 1, url: "https://github.com/other-org/private/issues/1" },
    ...sampleRef,
  ], {
    runGh: async (args) => args.includes("name=private")
      ? { code: 1, stdout: JSON.stringify({ data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository with the name 'other-org/private'." }] }), stderr: "gh: Could not resolve to a Repository with the name 'other-org/private'.\n" }
      : { code: 0, stdout: JSON.stringify({ data: { repository: { i0: { __typename: "PullRequest", number: 1, state: "MERGED", merged: true, url: "https://github.com/ourostack/desk/pull/1" } } } }) },
  })
  assert.deepEqual(unseen.errors, [{ repo: "other-org/private", code: "repo_not_found" }])
  assert.equal(unseen.states.get("ourostack/desk#1").resolved, true)
  // Partial GraphQL error still returns data on non-zero exit
  const partial = await reconcileGithubRefs([
    ...sampleRef,
    { id: "ourostack/desk#2", owner: "ourostack", repo: "desk", fullRepo: "ourostack/desk", kind: "pull", number: 2, url: "https://github.com/ourostack/desk/pull/2" },
    { id: "ourostack/desk#3", owner: "ourostack", repo: "desk", fullRepo: "ourostack/desk", kind: "issue", number: 3, url: "https://github.com/ourostack/desk/issues/3" },
  ], {
    runGh: async () => ({
      code: 1,
      stdout: JSON.stringify({
        data: {
          repository: {
            i0: { __typename: "PullRequest", number: 1, state: "MERGED", merged: true, url: "https://github.com/ourostack/desk/pull/1", mergedAt: "2026-12-09T00:00:00Z" },
            i1: { __typename: "PullRequest", number: 2, state: "OPEN", merged: false, url: "https://github.com/ourostack/desk/pull/2" },
            i2: { __typename: "Discussion", number: 3 },
          },
        },
        errors: [{ message: "partial" }],
      }),
    }),
  })
  assert.equal(partial.states.get("ourostack/desk#1").resolved, true)
  assert.equal(partial.states.get("ourostack/desk#2").state, "OPEN")
  assert.equal(partial.states.get("ourostack/desk#3").state, "unknown")
  // Throwing graphqlRunner caught gracefully
  const threw = await reconcileGithubRefs(sampleRef, { graphqlRunner: async () => { throw new Error("boom") } })
  assert.equal(threw.errors[0].code, "gh_failed")

  // 4. clusterOpenFriction: reconcile_class, flush_health, loop_alarm, duplicate theme suffix, signal/class merge, empty tokens fallback, card-only resolved entry, limit truncation
  const nowIso = NOW.toISOString()
  const clustered = clusterOpenFriction({
    entries: [
      { path: "_meta/friction.md", index: 0, hash: "h1", raw: "a", title: "123 456", timestamp: null, card_key: null, plugin: "alpha", friction_class: "docs", signal: null, error_codes: [], linked_urls: [] },
      { path: "_meta/friction.md", index: 1, hash: "h2", raw: "b", title: "123 456", timestamp: nowIso, card_key: null, plugin: "alpha", friction_class: "other", signal: null, error_codes: [], linked_urls: [] },
      { path: "_meta/friction.md", index: 2, hash: "h3", raw: "c", title: "zebra", timestamp: nowIso, card_key: null, plugin: "alpha", friction_class: "docs", signal: "tool_failures", error_codes: [], linked_urls: [] },
      { path: "_meta/friction.md", index: 3, hash: "h4", raw: "d", title: "zebra moon", timestamp: nowIso, card_key: null, plugin: "alpha", friction_class: "other", signal: "tool_failures", error_codes: [], linked_urls: [] },
      { path: "_meta/friction.md", index: 4, hash: "h5", raw: "e", title: "card linked no urls", timestamp: nowIso, card_key: "desk_problem:ourostack/desk#50", plugin: "desk", friction_class: null, signal: null, error_codes: [], linked_urls: [] },
    ],
    openCards: [
      { key: "reconcile_class:pr_open", source: "reconcile_class", title: "Reconcile mismatch: pr_open", evidence: [], opened_at: nowIso, state: "open", claim: null, plugin: "desk", signal: null, kaizen_url: null, countermeasure: null },
      { key: "flush_health:frozen", source: "flush_health", title: "Factory delivery is frozen", evidence: [], opened_at: nowIso, state: "open", claim: null, plugin: "desk", signal: null, kaizen_url: null, countermeasure: null },
      { key: "loop_alarm:label_lag", source: "loop_alarm", title: "Label lag", evidence: [], opened_at: nowIso, state: "open", claim: null, plugin: "desk", signal: null, kaizen_url: null, countermeasure: null },
      { key: "desk_problem:ourostack/desk#50", source: "desk_problem", title: "Desk problem", evidence: ["issue:ourostack/desk#50"], opened_at: nowIso, state: "open", claim: null, plugin: "desk", signal: null, kaizen_url: null, countermeasure: null },
    ],
    reconciledStates: new Map([["ourostack/desk#50", { state: "CLOSED", resolved: true, url: "https://github.com/ourostack/desk/issues/50", merged_pr_url: null }]]),
    now: NOW,
    limit: 2,
  })
  assert.equal(clustered.clusters_truncated, true)
  assert.equal(clustered.clusters.length, 2)
  assert.equal(clustered.already_resolved.some((r) => r.kind === "entry" && r.hash === "h5"), true)

  // Theme collision suffix (-2) when two components share the same top token
  const collide = clusterOpenFriction({
    entries: [
      { path: "_meta/friction.md", index: 0, hash: "c1", raw: "x", title: "alpha", timestamp: nowIso, card_key: null, plugin: "beta", friction_class: "other", signal: null, error_codes: [], linked_urls: [] },
      { path: "_meta/friction.md", index: 1, hash: "c2", raw: "y", title: "alpha", timestamp: nowIso, card_key: null, plugin: "beta", friction_class: "other", signal: null, error_codes: [], linked_urls: [] },
    ],
    openCards: [],
    now: NOW,
  })
  assert.deepEqual(collide.clusters.map((c) => c.cluster_id).sort(), ["beta:alpha", "beta:alpha-2"])

  // 5. archiveFrictionEntries edge cases: empty, invalid location, path traversal, non-git, track archive, existing archive append without trailing newline, commit: false, commit failure
  assert.equal((await archiveFrictionEntries({ deskRoot: scanRoot, targets: [] })).status, "no_change")
  assert.equal((await archiveFrictionEntries({ deskRoot: "relative", targets: [{ path: "_meta/friction.md", hash: "x" }] })).result, "invalid_location")
  assert.equal((await archiveFrictionEntries({ deskRoot: scanRoot, targets: [{ path: "../escape.md", hash: "x" }] })).result, "invalid_location")

  const archDesk = await mkTempRoot("desk-arch-edges-")
  await fs.mkdir(path.join(archDesk, "desks", "ari", "ops", "_friction", "_archive"), { recursive: true })
  const trackFile = path.join(archDesk, "desks", "ari", "ops", "_friction", "2026-12-09-snag.md")
  await fs.writeFile(trackFile, "No status line entry\n", "utf8")
  const parsedTrack = parseFrictionMarkdown("No status line entry\n", { filePath: "desks/ari/ops/_friction/2026-12-09-snag.md" })
  const archNoGit = await archiveFrictionEntries({
    deskRoot: archDesk,
    personPrefix: "desks/ari",
    targets: [
      { path: "desks/ari/ops/_friction/2026-12-09-snag.md", hash: parsedTrack.entries[0].hash },
      { path: "desks/ari/ops/_friction/missing.md", hash: "none" },
    ],
    statusTextFor: () => "done.",
    now: NOW,
    commit: true,
    schedulePush: () => {},
  })
  assert.equal(archNoGit.commit, "not_git")
  assert.equal(archNoGit.archived_count, 1)
  assert.equal(await fs.readFile(trackFile, "utf8"), "")
  assert.equal(await archivedText(path.join(archDesk, "desks", "ari"), "ops"), "No status line entry\n\n**Status**: done.\n")

  // Archive with commit: false and no matching entries -> no_change
  const archNoMatch = await archiveFrictionEntries({
    deskRoot: archDesk,
    personPrefix: "desks/ari",
    targets: [{ path: "desks/ari/ops/_friction/2026-12-09-snag.md", hash: "does-not-exist" }],
    statusTextFor: () => "done.",
    now: NOW,
    commit: false,
  })
  assert.equal(archNoMatch.status, "no_change")

  // 6. rollupFriction edge cases: unreadable_folder, reconcile with 0 refs, preview with already_resolved, archive_cluster errors (not found, missing resolution, dirty), card-only reconcile non-git & git commit
  const badDesk = await mkTempRoot("desk-bad-rollup-")
  await fs.mkdir(path.join(badDesk, "_meta"), { recursive: true })
  await fs.writeFile(path.join(badDesk, "_meta", "improvement"), "file-not-dir", "utf8")
  assert.equal((await rollupFriction({ deskRoot: badDesk, now: NOW })).code, "unreadable_folder")

  const emptyDesk = await mkTempRoot("desk-empty-rollup-")
  const emptyRec = await rollupFriction({ deskRoot: emptyDesk, reconcile: true, apply: true, now: NOW })
  assert.equal(emptyRec.reconcile.queries_run, 0)
  assert.equal(emptyRec.applied.commit, "no_change")
  assert.equal((await rollupFriction({ deskRoot: emptyDesk, archiveCluster: "desk:missing", apply: true, resolution: "x", now: NOW })).code, "cluster_not_found")

  // Preview reconcile with already_resolved (apply: false) + card-only reconcile apply on non-git desk
  await openImprovement({ deskRoot: emptyDesk, personPrefix: "", key: cardKey("desk_problem", "ourostack/desk#701"), source: "desk_problem", evidence: ["issue:ourostack/desk#701"], plugin: "desk", signal: null, now: RECENT })
  const closed701 = async () => ({ ok: true, data: { repository: { i0: { __typename: "Issue", number: 701, state: "CLOSED", stateReason: "COMPLETED", url: "https://github.com/ourostack/desk/issues/701", closedAt: nowIso, closedByPullRequestsReferences: { nodes: [] } } } } })
  const preview701 = await rollupFriction({ deskRoot: emptyDesk, reconcile: true, apply: false, graphqlRunner: closed701, now: NOW })
  assert.match(preview701.summary, /already-resolved/u)
  const applyNonGit701 = await rollupFriction({ deskRoot: emptyDesk, reconcile: true, apply: true, graphqlRunner: closed701, now: NOW, schedulePush: () => {} })
  assert.equal(applyNonGit701.applied.commit, "not_git")
  assert.equal(applyNonGit701.applied.closed_cards.length, 1)

  // archiveCluster over a dirty friction file, then with no resolution
  const { deskRoot: dirtArchDesk, git: dirtGit } = await mkGitDesk("desk-dirt-arch-")
  await fs.writeFile(path.join(dirtArchDesk, "_meta", "friction.md"), "## 2026-12-09 — idle-proxy rss\n**Status**: open.\n", "utf8")
  dirtGit("add", "_meta/friction.md")
  dirtGit("commit", "-q", "-m", "seed")
  await fs.appendFile(path.join(dirtArchDesk, "_meta", "friction.md"), "\ndirty\n", "utf8")
  assert.equal((await rollupFriction({ deskRoot: dirtArchDesk, apply: true, archiveCluster: "desk:mcp-footprint", resolution: "done", now: NOW })).code, "dirty_friction_file")
  dirtGit("commit", "-q", "-am", "settle")
  const unresolved = await rollupFriction({ deskRoot: dirtArchDesk, apply: true, archiveCluster: "desk:mcp-footprint", resolution: "", now: NOW, schedulePush: () => {} })
  assert.equal(unresolved.archived_cluster.archived_entries, 1)
  assert.match(unresolved.resolution_note, /^Pass `resolution` next time/u)
  assert.match(dirtGit("show", "HEAD"), /closed, with no resolution given/u)

  // Reconcile apply with BOTH a resolved card AND a dirty friction file commits cards only!
  const k702 = cardKey("desk_problem", "ourostack/desk#702")
  await openImprovement({ deskRoot: dirtArchDesk, personPrefix: "", key: k702, source: "desk_problem", evidence: ["issue:ourostack/desk#702"], plugin: "desk", signal: null, now: RECENT })
  await fs.writeFile(path.join(dirtArchDesk, "_meta", "friction.md"), "## 2026-12-09 — Issue 702\nSee https://github.com/ourostack/desk/issues/702.\n**Status**: open.\n", "utf8")
  dirtGit("add", "_meta")
  dirtGit("commit", "-q", "-m", "seed 702")
  await fs.appendFile(path.join(dirtArchDesk, "_meta", "friction.md"), "\ndirty\n", "utf8")
  const cardsOnlyRec = await rollupFriction({
    deskRoot: dirtArchDesk,
    reconcile: true,
    apply: true,
    now: NOW,
    schedulePush: () => {},
    graphqlRunner: async () => ({ ok: true, data: { repository: { i0: { __typename: "Issue", number: 702, state: "CLOSED", stateReason: "COMPLETED", url: "https://github.com/ourostack/desk/issues/702", closedAt: nowIso, closedByPullRequestsReferences: { nodes: [] } } } } }),
  })
  assert.equal(cardsOnlyRec.applied.commit, "committed_cards_only")

  // Card-only reconcile on git desk when commit fails
  const { deskRoot: cardFailDesk } = await mkGitDesk("desk-card-fail-")
  const k703 = cardKey("desk_problem", "ourostack/desk#703")
  await openImprovement({ deskRoot: cardFailDesk, personPrefix: "", key: k703, source: "desk_problem", evidence: ["issue:ourostack/desk#703"], plugin: "desk", signal: null, now: RECENT })
  const failCardCommit = await rollupFriction({
    deskRoot: cardFailDesk,
    reconcile: true,
    apply: true,
    now: NOW,
    schedulePush: () => {},
    spawnGit: (_cmd, args) => (args.slice(2)[0] === "add" ? { status: 1, stdout: "", stderr: "fail" } : { status: 0, stdout: "true\n", stderr: "" }),
    graphqlRunner: async () => ({ ok: true, data: { repository: { i0: { __typename: "Issue", number: 703, state: "CLOSED", stateReason: "COMPLETED", url: "https://github.com/ourostack/desk/issues/703", closedAt: nowIso, closedByPullRequestsReferences: { nodes: [] } } } } }),
  })
  assert.equal(failCardCommit.applied.commit.status, "failed")

  // Final branch assertions for 100% coverage across friction-rollup.js and tools/improvement.js:
  // 1. safeBaseDir bad personPrefix, readRegularFileBounded symlink/not_regular on _meta/friction.md, duplicate URLs, two ## without ---
  const symDesk = await mkTempRoot("desk-meta-sym-")
  await fs.mkdir(path.join(symDesk, "_meta", "friction.md"), { recursive: true })
  assert.equal((await scanOpenFriction({ deskRoot: symDesk })).skipped.not_regular, 1)
  await removeTree(path.join(symDesk, "_meta", "friction.md"))
  await fs.writeFile(path.join(symDesk, "_meta", "real.md"), "real", "utf8")
  try {
    await fs.symlink(path.join(symDesk, "_meta", "real.md"), path.join(symDesk, "_meta", "friction.md"))
    assert.equal((await scanOpenFriction({ deskRoot: symDesk })).skipped.symlink, 1)
  } catch {
    // symlink restricted
  }
  const dupUrlsAndHeadings = parseFrictionMarkdown(
    "## 2026-12-09 — First\nhttps://github.com/ourostack/desk/issues/1 and https://github.com/ourostack/desk/issues/1\n## 2026-12-09 — Second\nBody\n",
    { filePath: "_meta/friction.md" },
  )
  assert.equal(dupUrlsAndHeadings.entries.length, 2)
  assert.equal(dupUrlsAndHeadings.entries[0].linked_urls.length, 1)

  // 2. defaultGraphqlRunner branches: missing stdout, ok without errors array, graphqlRunner ok:false without code, PR without mergedAt/closedAt, Issue without url/closedAt
  assert.equal((await reconcileGithubRefs(sampleRef, { runGh: async () => ({ code: 1 }) })).errors[0].code, "gh_failed")
  assert.equal((await reconcileGithubRefs(sampleRef, { runGh: async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { i0: { __typename: "PullRequest", number: 1, state: "OPEN", merged: false, url: "bad-url" } } } }) }) })).states.get("ourostack/desk#1").closed_at, null)
  assert.equal((await reconcileGithubRefs(sampleRef, { graphqlRunner: async () => ({ ok: false }) })).errors[0].code, "gh_failed")
  const noUrlIssue = await reconcileGithubRefs(sampleRef, {
    graphqlRunner: async () => ({ ok: true, data: { repository: { i0: { __typename: "Issue", number: 1, state: "CLOSED" } } } }),
  })
  assert.equal(noUrlIssue.states.get("ourostack/desk#1").url, null)

  // 3. clusterOpenFriction branches: default now, card linked by entry with extra URL, duplicate issue id across two cards, entry linking by URL without card_key + card extra pointer, card resolved while entry stays open, resolved card with merged_pr_url + card-only entry
  assert.equal(clusterOpenFriction({ entries: [], openCards: [] }).drain_due, false)
  const linkedExtra = clusterOpenFriction({
    entries: [
      { path: "_meta/friction.md", index: 0, hash: "le1", raw: "note", title: "Note with `backticked` token", timestamp: nowIso, card_key: cardKey("friction_candidate", FP1), plugin: "desk", friction_class: null, signal: null, error_codes: [], linked_urls: [{ id: "ourostack/desk#81", url: "https://github.com/ourostack/desk/issues/81" }, { id: "ourostack/desk#86", url: "https://github.com/ourostack/desk/issues/86" }] },
      { path: "_meta/friction.md", index: 1, hash: "le2", raw: "note2", title: "Note 2", timestamp: nowIso, card_key: null, plugin: "desk", friction_class: null, signal: null, error_codes: [], linked_urls: [{ id: "ourostack/desk#82", url: "https://github.com/ourostack/desk/issues/82" }] },
      { path: "_meta/friction.md", index: 2, hash: "le3", raw: "note3", title: "Note 3", timestamp: nowIso, card_key: cardKey("desk_problem", "ourostack/desk#83"), plugin: "desk", friction_class: null, signal: null, error_codes: [], linked_urls: [] },
      { path: "_meta/friction.md", index: 3, hash: "le4", raw: "note4", title: "Note 4", timestamp: nowIso, card_key: null, plugin: "desk", friction_class: null, signal: null, error_codes: [], linked_urls: [{ id: "ourostack/desk#83", url: "https://github.com/ourostack/desk/issues/83" }, { id: "ourostack/desk#84", url: "https://github.com/ourostack/desk/issues/84" }] },
    ],
    openCards: [
      { key: cardKey("friction_candidate", FP1), source: "friction_candidate", title: "System friction", evidence: ["issue:ourostack/desk#81"], opened_at: nowIso, state: "open", claim: null, plugin: "desk", signal: null, kaizen_url: null, countermeasure: null },
      { key: cardKey("desk_problem", "ourostack/desk#82"), source: "desk_problem", title: "Desk problem", evidence: ["issue:ourostack/desk#82", "issue:ourostack/desk#85"], opened_at: nowIso, state: "open", claim: null, plugin: "desk", signal: null, kaizen_url: null, countermeasure: null },
      { key: cardKey("friction_candidate", FP2), source: "friction_candidate", title: "Duplicate issue card", evidence: ["issue:ourostack/desk#82"], opened_at: nowIso, state: "open", claim: null, plugin: "desk", signal: null, kaizen_url: null, countermeasure: null },
      { key: cardKey("desk_problem", "ourostack/desk#83"), source: "desk_problem", title: "Resolved card", evidence: ["issue:ourostack/desk#83"], opened_at: nowIso, state: "open", claim: null, plugin: "desk", signal: null, kaizen_url: null, countermeasure: null },
    ],
    reconciledStates: new Map([
      ["ourostack/desk#81", { state: "OPEN", resolved: false, url: "https://github.com/ourostack/desk/issues/81", merged_pr_url: null }],
      ["ourostack/desk#82", { state: "OPEN", resolved: false, url: "https://github.com/ourostack/desk/issues/82", merged_pr_url: null }],
      ["ourostack/desk#83", { state: "CLOSED", resolved: true, url: null, merged_pr_url: PR_URL }],
      ["ourostack/desk#84", { state: "OPEN", resolved: false, url: "https://github.com/ourostack/desk/issues/84", merged_pr_url: null }],
      ["ourostack/desk#85", { state: "OPEN", resolved: false, url: "https://github.com/ourostack/desk/issues/85", merged_pr_url: null }],
      ["ourostack/desk#86", { state: "OPEN", resolved: false, url: "https://github.com/ourostack/desk/issues/86", merged_pr_url: null }],
    ]),
    now: NOW,
  })
  assert.equal(linkedExtra.already_resolved.some((r) => r.kind === "entry" && r.hash === "le3" && r.merged_pr_url === PR_URL), true)
  // Entry #1 linked to card #82 also picks up card #82's extra pointer #85
  assert.ok(linkedExtra.clusters.some((c) => c.linked_issues.includes("https://github.com/ourostack/desk/issues/85")))

  // 4. archiveFrictionEntries: 2 track files archiving into same archive bucket + trailing newline + commit: false returning "archived"
  const multiArch = await mkTempRoot("desk-multi-arch-")
  await fs.mkdir(path.join(multiArch, "ops", "_friction", "_archive"), { recursive: true })
  await fs.writeFile(path.join(multiArch, "ops", "_friction", "2026-12-09-a.md"), "Entry A\n", "utf8")
  await fs.writeFile(path.join(multiArch, "ops", "_friction", "2026-12-09-b.md"), "Entry B\n", "utf8")
  const pA = parseFrictionMarkdown("Entry A\n", { filePath: "ops/_friction/2026-12-09-a.md" })
  const pB = parseFrictionMarkdown("Entry B\n", { filePath: "ops/_friction/2026-12-09-b.md" })
  const archTwo = await archiveFrictionEntries({
    deskRoot: multiArch,
    targets: [
      { path: "ops/_friction/2026-12-09-a.md", hash: pA.entries[0].hash },
      { path: "ops/_friction/2026-12-09-b.md", hash: pB.entries[0].hash },
    ],
    statusTextFor: () => "done.",
    now: NOW,
    commit: false,
  })
  assert.equal(archTwo.status, "archived")
  assert.equal(archTwo.archived_count, 2)

  // 5. rollupFriction & frictionBacklogSummary truncated: true flags via maxFiles
  assert.equal((await rollupFriction({ deskRoot: multiArch, maxFiles: 1, now: NOW })).truncated, true)
  assert.equal((await frictionBacklogSummary({ deskRoot: multiArch, maxFiles: 1, now: NOW })).truncated, true)

  // 6. tools/improvement.js remaining branches: default env/input on improvement_next, batch ship with 0 skipped & bad countermeasure (no result.key) with & without archive_friction
  const { deskRoot: impEdgeDesk } = await mkGitDesk("desk-imp-edge-")
  const impEnv = await mkMachineEnv("desk-imp-edge-state-")
  const prevHome = process.env.HOME
  const prevXdg = process.env.XDG_STATE_HOME
  const prevCi = process.env.CI
  const prevGh = process.env.GITHUB_ACTIONS
  process.env.HOME = impEnv.HOME
  process.env.XDG_STATE_HOME = impEnv.XDG_STATE_HOME
  delete process.env.CI
  delete process.env.GITHUB_ACTIONS
  try {
    assert.equal((await improvement_next({ deskRoot: impEdgeDesk, schedulePush: () => {} })).status, "none_open")
  } finally {
    process.env.HOME = prevHome
    process.env.XDG_STATE_HOME = prevXdg
    if (prevCi !== undefined) process.env.CI = prevCi
    if (prevGh !== undefined) process.env.GITHUB_ACTIONS = prevGh
  }
  const ke1 = cardKey("friction_candidate", FP1)
  const ke2 = cardKey("friction_candidate", FP2)
  await openImprovement({ deskRoot: impEdgeDesk, personPrefix: "", key: ke1, source: "friction_candidate", evidence: [`fingerprint:${FP1}`], plugin: "desk", signal: null, now: RECENT })
  await openImprovement({ deskRoot: impEdgeDesk, personPrefix: "", key: ke2, source: "friction_candidate", evidence: [`fingerprint:${FP2}`], plugin: "desk", signal: null, now: RECENT })
  const ce1 = await improvement_next({ deskRoot: impEdgeDesk, input: {}, env: impEnv, now: NOW, schedulePush: () => {} })
  // Batch ship without archive_friction where 0 cards skipped
  const cleanShipNoArch = await improvement_update({ deskRoot: impEdgeDesk, input: { key: ce1.card.key, claim_id: ce1.claim_id, card_keys: [ke1, ke2], countermeasure: PR_URL }, now: NOW, schedulePush: () => {} })
  assert.equal(cleanShipNoArch.status, "updated")
  assert.equal(cleanShipNoArch.state, "shipped")
  assert.equal("skipped_keys" in cleanShipNoArch, false)
})

test("scans and reconciles >256 KiB _meta/friction.md by default and warns without failing when a friction file exceeds maxFileBytes", async (t) => {
  const { deskRoot, git } = await mkGitDesk("desk-large-friction-")
  t.after(() => removeTree(deskRoot))

  const keyClosed = cardKey("desk_problem", "ourostack/desk#901")
  await openImprovement({
    deskRoot,
    personPrefix: "",
    key: keyClosed,
    source: "desk_problem",
    evidence: ["issue:ourostack/desk#901"],
    plugin: "desk",
    signal: null,
    now: RECENT,
  })

  // Build a >340 KiB _meta/friction.md (exceeding the previous 256 KiB cap) with resolved + still-open entries.
  const paddingEntry = [
    "## 2026-11-15 — Historical landed backlog entry",
    `**What happened**: ${"accumulated dogfood friction detail ".repeat(120)}`,
    "**Status**: landed in ourostack/desk PR #100.",
  ].join("\n")
  const sections = ["# Friction log"]
  for (let i = 0; i < 85; i += 1) sections.push(paddingEntry)
  sections.push([
    "## 2026-12-08 — Closed issue awaiting reconciliation",
    `Improvement card key: \`${keyClosed}\`.`,
    "See https://github.com/ourostack/desk/issues/901.",
    "**Status**: open.",
  ].join("\n"))
  sections.push([
    "## 2026-12-09 — Still open issue",
    "See https://github.com/ourostack/desk/issues/902.",
    "**Status**: open.",
  ].join("\n"))
  const largeMarkdown = `${sections.join("\n\n---\n\n")}\n`
  assert.ok(Buffer.byteLength(largeMarkdown, "utf8") > 340 * 1024, "fixture exceeds the old 256 KiB cap")

  const frictionPath = path.join(deskRoot, "_meta", "friction.md")
  await fs.writeFile(frictionPath, largeMarkdown, "utf8")
  git("add", "_meta")
  git("commit", "-q", "-m", "seed large friction backlog")

  const graphqlRunner = async ({ numbers }) => ({
    ok: true,
    data: {
      repository: Object.fromEntries(numbers.map((num, index) => [
        `i${index}`,
        num === 901
          ? {
              __typename: "Issue",
              number: 901,
              state: "CLOSED",
              stateReason: "COMPLETED",
              url: "https://github.com/ourostack/desk/issues/901",
              closedAt: NOW.toISOString(),
              closedByPullRequestsReferences: { nodes: [{ url: PR_URL, merged: true, mergedAt: NOW.toISOString() }] },
            }
          : {
              __typename: "Issue",
              number: num,
              state: "OPEN",
              stateReason: null,
              url: `https://github.com/ourostack/desk/issues/${num}`,
              closedAt: null,
              closedByPullRequestsReferences: { nodes: [] },
            },
      ])),
    },
  })

  const reconciled = await rollupFriction({
    deskRoot,
    reconcile: true,
    apply: true,
    now: NOW,
    graphqlRunner,
    schedulePush: () => {},
  })
  assert.equal(reconciled.status, "ok")
  assert.equal(reconciled.warnings, undefined)
  assert.equal(reconciled.skipped, undefined)
  assert.deepEqual(reconciled.applied.shipped_cards, [keyClosed])
  assert.equal(reconciled.applied.archived_entries, 1)
  assert.equal(reconciled.applied.commit, "committed")
  assert.equal(reconciled.totals.open_entries, 1)

  const liveAfter = await fs.readFile(frictionPath, "utf8")
  assert.equal(liveAfter.includes("ourostack/desk/issues/901"), false)
  assert.equal(liveAfter.includes("ourostack/desk/issues/902"), true)

  // When a friction file exceeds the configured byte limit, rollupFriction succeeds with a non-fatal warning.
  const warned = await rollupFriction({ deskRoot, maxFileBytes: 1024, now: NOW })
  assert.equal(warned.status, "ok")
  assert.equal(warned.skipped.too_large, 1)
  assert.equal(warned.warnings.length, 1)
  assert.match(warned.warnings[0], /_meta\/friction\.md/u)
  assert.match(warned.warnings[0], /1024 bytes/u)
  assert.match(warned.summary, /Warning:.*_meta\/friction\.md/u)
})

test("an older log another session removes while its entries are archived stays removed, with each entry in a file of its own", async (t) => {
  const deskRoot = await mkTempRoot("desk-friction-gone-")
  const file = await olderLog(deskRoot, ["only note"])
  const targets = await openTargets(deskRoot, "only note")
  const mkdir = fs.mkdir
  t.mock.method(fs, "mkdir", async (...args) => {
    await fs.unlink(file)
    return mkdir(...args)
  })
  assert.equal((await archiveFrictionEntries({ deskRoot, targets, statusTextFor: () => "landed", commit: false })).archived_count, 1)
  assert.deepEqual(await fs.readdir(path.join(deskRoot, "_meta")), ["_friction"])
  assert.equal(await archivedText(deskRoot), "only note\n\n**Status**: landed\n")
})

test("archiving an entry of an older log twice at once keeps one copy of it and every other entry, also when Windows refuses to replace an open file", async (t) => {
  const deskRoot = await mkTempRoot("desk-friction-open-")
  const file = await olderLog(deskRoot, ["first note", "second note"])
  const targets = await openTargets(deskRoot, "first note")
  const archive = () => archiveFrictionEntries({ deskRoot, targets, statusTextFor: () => "landed", commit: false })
  await callsAgainstOpenReader(t, file, [archive, archive])
  assert.equal(await fs.readFile(file, "utf8"), "second note\n")
  assert.equal(await archivedText(deskRoot), "first note\n\n**Status**: landed\n")
})

test("archiving an entry moves its own file, whatever its text looks like, and leaves the others alone", async () => {
  const deskRoot = await mkTempRoot("desk-friction-own-")
  const body = "# Slow boot\n\n## What happened\n\nIt waited.\n\n---\n\n## What helped\n\nNothing."
  const add = (input) => friction_add({ deskRoot, input, schedulePush: () => {} })
  const entry = await add({ body })
  const other = await add({ track: "ops", body: "Another note." })
  const { entries } = await scanOpenFriction({ deskRoot, personPrefix: "" })
  assert.deepEqual(entries.map(({ path: from, track, title, raw }) => ({ from, track, title, raw })).sort((a, b) => a.from.localeCompare(b.from)), [
    { from: entry.path, track: null, title: "Slow boot", raw: body },
    { from: other.path, track: "ops", title: "Another note.", raw: "Another note." },
  ])
  const targets = entries.filter((open) => open.path === entry.path).map(({ path: from, hash }) => ({ path: from, hash }))
  const archive = () => archiveFrictionEntries({ deskRoot, targets, statusTextFor: () => "landed", commit: false })
  const results = await Promise.all([archive(), archive()])
  assert.deepEqual(results.map((result) => result.archived_count).sort(), [0, 1])
  assert.deepEqual(await fs.readdir(path.join(deskRoot, "_meta", "_friction")), ["_archive"])
  assert.deepEqual(await fs.readdir(path.join(deskRoot, "_meta", "_friction", "_archive")), [path.basename(entry.path)])
  assert.equal(await archivedText(deskRoot), `${body}\n\n**Status**: landed\n`)
  assert.equal(await fs.readFile(path.join(deskRoot, other.path), "utf8"), "Another note.\n")
  assert.equal((await scanOpenFriction({ deskRoot, personPrefix: "" })).entries.length, 1)
})

test("a committed entry's move is one commit, and a move that fails is reported", { skip: process.platform === "win32" }, async (t) => {
  const deskRoot = await mkTempRoot("desk-friction-move-")
  const git = (...args) => {
    const run = spawnSync("git", ["-C", deskRoot, ...args], { encoding: "utf8" })
    assert.equal(run.status, 0, run.stderr)
    return run.stdout
  }
  git("init", "-q")
  git("config", "user.email", "test@example.com")
  git("config", "user.name", "Test")
  const archive = async (body) => {
    const added = await friction_add({ deskRoot, input: { body }, schedulePush: () => {} })
    return { added, run: async () => archiveFrictionEntries({ deskRoot, targets: await openTargets(deskRoot, body), statusTextFor: () => "landed", schedulePush: () => {} }) }
  }
  const { added, run } = await archive("only note")
  assert.equal((await run()).commit, "committed")
  assert.deepEqual(git("show", "--no-renames", "--name-only", "--format=", "HEAD").trim().split("\n"), [added.path, added.path.replace("_friction/", "_friction/_archive/")])
  assert.equal(git("status", "--porcelain"), "")

  const stuck = await archive("stuck note")
  await fs.mkdir(path.join(deskRoot, stuck.added.path.replace("_friction/", "_friction/_archive/")))
  await assert.rejects(stuck.run(), { code: "EISDIR" })
})

test("status lines written as list items, with the colon inside bold, or as fixed/superseded/applied close the entry, and archiving rewrites that line in place", async () => {
  const notes = [
    "## 2026-10-01 — Bullet bold\n- **Status:** resolved (2026-09-27).",
    "## 2026-10-01 — Bullet plain\n- Status: resolved by ourostack/desk#136.",
    "## 2026-10-01 — Fixed\nStatus: fixed for this task.",
    "## 2026-10-01 — Superseded\n**Status**: Superseded, checked on 3.2.1491.",
    "## 2026-10-01 — Applied\n- Status: applied 2026-10-25 (#468 merged).",
    "## 2026-10-01 — Bold word\nStatus: **resolved**",
    "## 2026-10-01 — Still open bullet\n- **Status:** open",
    "## 2026-10-01 — In flight\nStatus: fix in flight",
    "## 2026-10-01 — Mentions it\nThe word Status: resolved appears mid-line only.",
  ]
  const parsed = parseFrictionMarkdown(notes.join("\n\n---\n\n"), { filePath: "_meta/friction.md" })
  assert.deepEqual(
    parsed.entries.map((entry) => [entry.title, entry.closed]),
    [
      ["Bullet bold", true],
      ["Bullet plain", true],
      ["Fixed", true],
      ["Superseded", true],
      ["Applied", true],
      ["Bold word", true],
      ["Still open bullet", false],
      ["In flight", false],
      ["Mentions it", false],
    ],
  )

  const deskRoot = await mkTempRoot("desk-rollup-status-forms-")
  await olderLog(deskRoot, ["## 2026-10-01 — Still open bullet\n- **Status:** open"])
  const [target] = await openTargets(deskRoot, "Still open bullet")
  const archived = await archiveFrictionEntries({ deskRoot, targets: [target], statusTextFor: () => "resolved by PR.", now: NOW, commit: false })
  assert.equal(archived.archived_count, 1)
  assert.equal(await archivedText(deskRoot), "## 2026-10-01 — Still open bullet\n- **Status:** resolved by PR.\n")
})

#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const schemaVersion = 1;
const polarities = new Set(["must", "must_not"]);
const evidenceTypes = new Set(["response", "tool_call", "file", "git", "state", "timing"]);

function hasText(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fail(message) {
  throw new Error(message);
}

function validateReasoningEffort(value, label) {
  const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
  if (!levels.includes(value)) fail(`${label} must be one of: ${levels.join(", ")}`);
}

function unique(values, label) {
  const seen = new Set();
  for (const value of values) {
    if (!hasText(value)) fail(`${label} must be a non-empty string`);
    if (seen.has(value)) fail(`duplicate ${label}: ${value}`);
    seen.add(value);
  }
}

function normalizeSource(content) {
  return content.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n");
}

// One knownFailure or settledMiss object, or a list of them when several cases missed for different reasons.
function listed(value) {
  return value === undefined ? [] : [value].flat();
}

function contractFingerprint(suite) {
  // knownFailure and settledMiss say what a miss means and machine says where to run; none is part of the behavior contract a receipt covers.
  const { knownFailure, settledMiss, machine, ...contract } = suite;
  return crypto.createHash("sha256").update(JSON.stringify(contract)).digest("hex");
}

function utcTimestamp(value, label) {
  const match = hasText(value) && value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/u);
  if (!match) fail(`${label} must be a valid UTC ISO timestamp`);
  const [, year, month, day, hour, minute, second, fraction = "0"] = match;
  const parts = [year, month, day, hour, minute, second, fraction.padEnd(3, "0")].map(Number);
  const date = new Date(0);
  date.setUTCFullYear(parts[0], parts[1] - 1, parts[2]);
  date.setUTCHours(parts[3], parts[4], parts[5], parts[6]);
  if ([date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()].some((part, index) => part !== parts[index])) {
    fail(`${label} must be a valid UTC ISO timestamp`);
  }
  return date.getTime();
}

function escapes(root, target) {
  const relative = path.relative(root, target);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

// A source resolves under the primary root, or, for private input, under the fallback root (the repo) when it is absent from the
// primary one: so a private suite's plugin sources resolve in the repo while its own prompts and worlds resolve in the input root.
function sourceFile(repoRoot, source, fallbackRoot) {
  if (!hasText(source) || path.isAbsolute(source)) fail(`source path must be repo-relative: ${source}`);
  for (const base of fallbackRoot === null ? [repoRoot] : [repoRoot, fallbackRoot]) {
    const root = fs.realpathSync(base);
    const candidate = path.resolve(root, source);
    if (escapes(root, candidate)) fail(`source path escapes repo root: ${source}`);
    if (!fs.existsSync(candidate)) continue;
    const resolved = fs.realpathSync(candidate);
    if (escapes(root, resolved)) fail(`source path resolves outside repo root: ${source}`);
    if (!fs.statSync(resolved).isFile()) fail(`missing source: ${source}`);
    return resolved;
  }
  fail(`missing source: ${source}`);
}

function sourceFingerprint(sources, repoRoot = process.cwd(), fallbackRoot = null, pluginsRoot = null) {
  if (!Array.isArray(sources) || sources.length === 0) fail("sources must be a non-empty array");
  unique(sources, "source path");
  const entries = sources.slice().sort().map((source) => {
    // The wording under test can live in a second checkout (--plugins-root): its plugin sources resolve there, so the
    // fingerprint reflects the skill that actually runs, while the suite's own prompts and worlds resolve in its root.
    const file = pluginsRoot !== null && /^plugins\//u.test(source) ? sourceFile(pluginsRoot, source, null) : sourceFile(repoRoot, source, fallbackRoot);
    const hash = crypto.createHash("sha256").update(normalizeSource(fs.readFileSync(file, "utf8"))).digest("hex");
    return `${source.replaceAll(path.sep, "/")}\n${hash}\n`;
  });
  return crypto.createHash("sha256").update(entries.join("")).digest("hex");
}

function readJson(file, context = "") {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    fail(`${context}invalid JSON in ${file}: ${error.message}`);
  }
}

const queueUsage = `gh api repos/OWNER/REPO/issues/comments/ID | node scripts/skill-evals.cjs queue [--base <ref>]
Read the owner's Group table. Only backticked commit IDs in "What lands together" supply Git evidence.
Also accepts a first line "Ready for evals: #12@<commit> then #34@<commit> + #56@<commit>" or "Ready for evals: none".
Use 7 to 40 hex digits per table reference. Paths span the merge base to each head, including earlier changes.
The comment declares order, not authorization or results.
Reads local Git objects against refs/remotes/origin/main by default. No checkout, model run or receipt.`;

function queueGit(args, input, allowMissing = false) {
  const result = require("node:child_process").spawnSync("git", ["-c", "core.warnAmbiguousRefs=true", ...args], {
    input, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" },
  });
  if (allowMissing && result.status !== 0) return null;
  if (result.status !== 0) fail(`Queue unavailable: git ${args.join(" ")} failed. Check that the base, commits and their history are available locally.`);
  // rev-parse can warn about an ambiguous ref and still exit successfully with one of the possible commits.
  if (args[0] === "rev-parse" && result.stderr.length) fail(`Queue unavailable: ambiguous or unverified revision ${args.at(-1)}. Use a full ref name or commit id.`);
  return result.stdout;
}

// A handoff can precede source review. Read declarations as data in one batch per tree, without checking it out.
function queueSuites(commit) {
  const files = queueGit(["ls-tree", "--full-tree", "-z", "--name-only", `${commit}:evals`]).toString().split("\0").filter(name => name.endsWith(".json"));
  if (!files.length) fail(`Queue unavailable: no suite declarations in ${commit}:evals/. Check the base and commits.`);
  if (!files.every(identifier)) fail(`Queue unavailable: check the suite filenames in ${commit}:evals/.`);
  const raw = queueGit(["cat-file", "--batch=%(objectsize)"], files.map(name => `${commit}:evals/${name}\n`).join(""));
  const suites = new Map();
  let offset = 0;
  for (const name of files) {
    const file = `evals/${name}`;
    const start = raw.indexOf(10, offset) + 1;
    const size = Number(raw.subarray(offset, start - 1).toString());
    let suite;
    try {
      suite = JSON.parse(raw.subarray(start, start + size).toString());
    } catch {
      fail(`Queue unavailable: check the JSON in ${commit}:${file}.`);
    }
    offset = start + size + 1;
    if (!identifier(suite?.id) || suites.has(suite.id) || !Array.isArray(suite.sources) || !suite.sources.length || !suite.sources.every(repoRelativePath)) {
      fail(`Queue unavailable: check the suite id and sources in ${commit}:${file}.`);
    }
    suites.set(suite.id, { file, sources: new Set(suite.sources), contract: contractFingerprint(suite) });
  }
  return suites;
}

function queueDeclaration(body) {
  const { markdownTables } = require("../plugins/desk/mcp/src/desk/crew-roster.js");
  const tables = markdownTables(body);
  const lines = body.trim().split(/\r?\n/u);
  const prefix = "Ready for evals:";
  if (tables.length) {
    const [{ header, rows }] = tables;
    if (tables.length !== 1 || header.join("|") !== "group|what lands together|who puts it together|suites|state" ||
        !rows.length || lines.some(line => line.trim().startsWith(prefix))) {
      fail(`Queue unavailable: supply one Group table or one "${prefix}" line. Fix: ${queueUsage}`);
    }
    let previous = 0;
    const declaredGroups = rows.map(row => {
      const [number, changes, owner, suites, state] = row;
      const group = Number(number);
      if (row.length !== 5 || !row.every(hasText) || !Number.isSafeInteger(group) || String(group) !== number || group <= previous) {
        fail("Queue unavailable: check the five cells and increasing group numbers in the handoff.");
      }
      previous = group;
      return { group, changes, owner, suites, state };
    });
    // A reference may cover several issues or only part of a change. Never assign the hash to a nearby issue.
    const groups = declaredGroups.map(({ changes }) => {
      const refs = [...changes.matchAll(/`([^`]+)`/gu)].map(match => match[1]).filter(ref => /^[a-f0-9]+$/iu.test(ref));
      return refs.length ? refs.map(change => ({ change, short: change.toLowerCase() })) : [{ change: null, short: null }];
    });
    return { declaredGroups, groups };
  }
  if (!lines[0].startsWith(prefix) || lines.slice(1).some(line => line.trim().startsWith(prefix))) {
    fail(`Queue unavailable: need a Group table or one "${prefix}" line at the start of the handoff. Fix: ${queueUsage}`);
  }
  const order = lines[0].slice(prefix.length).trim();
  const groups = order === "none" ? [] : order.split(" then ").map(group => group.split(" + ").map(item => {
    const match = /^(#[1-9]\d*)@([a-f0-9]{7,40})$/u.exec(item);
    if (!match) fail(`Queue unavailable: expected #number@commit. Fix: ${queueUsage}`);
    return { change: match[1], short: match[2] };
  }));
  return { groups };
}

function queueReport(input, baseRef) {
  let comment;
  try {
    comment = JSON.parse(input);
  } catch {
    fail(`Queue unavailable: expected one GitHub comment as JSON. Fix: ${queueUsage}`);
  }
  const commentUrl = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+#issuecomment-\d+$/u;
  if (!hasText(comment?.html_url) || !commentUrl.test(comment.html_url) || !hasText(comment.body)) {
    fail(`Queue unavailable: need the comment URL, edit time and body. Fix: ${queueUsage}`);
  }
  utcTimestamp(comment.updated_at, "Queue unavailable: comment updated_at");
  const source = { html_url: comment.html_url, updated_at: comment.updated_at };
  const { declaredGroups, groups } = queueDeclaration(comment.body);
  const resolve = (ref, allowMissing) => queueGit(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], undefined, allowMissing)?.toString().trim();
  const base = baseRef === undefined ? queueGit(["show-ref", "--verify", "--hash", "refs/remotes/origin/main"]).toString().trim() : resolve(baseRef);
  const changes = new Set();
  const heads = new Set();
  const declaredOrder = groups.map(group => group.map(({ change, short }) => {
    if (!short) return { change, head: null, mergeBase: null, unavailable: "No commit named in this group." };
    if (!/^[a-f0-9]{7,40}$/u.test(short)) return { change, head: null, mergeBase: null, unavailable: "Use 7 to 40 hex digits for a commit ID." };
    if (changes.has(change)) fail(`Queue unavailable: duplicate change ${change}. Check the handoff.`);
    changes.add(change);
    const head = resolve(short, Boolean(declaredGroups));
    if (!head) return { change, head: null, mergeBase: null, unavailable: "Cannot resolve this commit locally." };
    if (!head.startsWith(short)) fail(`Queue unavailable: ${short} does not identify that commit. Use the full commit id.`);
    if (heads.has(head)) fail(`Queue unavailable: duplicate commit for ${change}. Check the handoff.`);
    heads.add(head);
    const mergeBase = queueGit(["merge-base", "--all", base, head]).toString().trim();
    if (!commitId(mergeBase)) fail(`Queue unavailable: ${change} has multiple merge bases. Check the integration before comparing paths.`);
    if (mergeBase === head) {
      if (declaredGroups) return { change, head, mergeBase, unavailable: "Commit already in the base." };
      fail(`Queue unavailable: ${change} is already in the base. Check the handoff.`);
    }
    return { change, head, mergeBase };
  }));

  const maps = new Map();
  function suitesAt(commit) {
    if (!maps.has(commit)) maps.set(commit, queueSuites(commit));
    return maps.get(commit);
  }
  const bySuite = Object.create(null);
  const owners = [suitesAt(base)];
  for (const [index, entries] of declaredOrder.entries()) {
    const group = entries.filter(entry => !entry.unavailable);
    // Earlier groups may introduce suites that measure this group. Don't project later declarations backwards.
    owners.push(...group.map(({ head }) => suitesAt(head)));
    const ids = owners.flatMap(suites => [...suites.keys()]);
    for (const { change, head, mergeBase } of group) {
      const paths = queueGit(["diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", mergeBase, head, "--"]).toString().split("\0");
      const before = suitesAt(mergeBase);
      const after = suitesAt(head);
      for (const id of new Set([...ids, ...before.keys()])) {
        const old = before.get(id);
        const next = after.get(id);
        const touched = paths.filter(file => owners.some(suites => suites.get(id)?.sources.has(file)));
        if (old?.contract !== next?.contract) touched.push((next ?? old).file);
        if (touched.length) (bySuite[id] ??= []).push({ group: declaredGroups?.[index].group ?? index + 1, change, paths: touched });
      }
    }
  }
  const entries = declaredOrder.flat();
  const missing = entries.filter(entry => entry.unavailable).length;
  const commitEvidence = !missing ? "named heads only" : missing === entries.length ? "unavailable" : "partial";
  return {
    source, base, declaredGroups, declaredOrder, commitEvidence,
    bySuite: missing && !Object.keys(bySuite).length ? null : bySuite,
    scope: "The comment declares intent, not authorization or results. Paths run from the merge base to each head and can include earlier changes. They do not identify which commit, issue or selected line caused the overlap. Measure the exact integration once. Never retry a failure for a pass.",
  };
}

const revisionKinds = { request: "relevant_revision_request", controls: "trusted_evaluation_controls", status: "relevant_revision_status" };
const requestKeys = ["schemaVersion", "kind", "repository", "ref", "head", "previousHeads", "changedPaths", "events"];
const controlsKeys = ["schemaVersion", "kind", "source", "approvedRevision", "controls"];
// The complete frozen control contract. Equality of a fingerprint only proves equality of what it covers, so both the
// trusted envelope and a returned result's own controls must carry every field before either can authorize anything.
const controlContractKeys = ["dataset", "fixtureManifestSha256", "checkerManifestSha256", "admissionContractSha256", "toolingSourceManifestSha256", "bindingSha256", "runtime", "activation", "attemptPolicy", "baseline", "expectedCells", "cells"];
const controlHashKeys = ["fixtureManifestSha256", "checkerManifestSha256", "admissionContractSha256", "toolingSourceManifestSha256", "bindingSha256"];
const runtimeKeys = ["nodeVersion", "sdkVersion", "sdkLockSha256", "cliVersion", "cliSha256", "qualificationReceiptSha256", "sessionMode"];
// A candidate contributes repository, ref, exact head and public source bytes. Anything that would let it name its
// own grader, model, runtime, baseline, workflow auth, approval point or grade is refused rather than trusted.
const candidateControlKeys = new Set(["controls", "control", "fixture", "grader", "judge", "model", "reasoningEffort", "contextTier", "runtime", "baseline", "auth", "credentials", "secrets", "workflow", "approvedRevision", "grade", "green", "scored", "status"]);
const authReasons = new Set(["native_producer_not_qualified", "native_qualification_required", "auth_unavailable", "capacity_unavailable"]);
const gradedAttemptStatuses = new Set(["passed", "product_failure", "inconclusive"]);
// Terminal evidence belongs to the current run identity: it is only assigned after repository, ref, exact head and
// the complete frozen controls already matched. Ordered so the reported reason does not depend on result order.
const terminalDispositions = ["AUTH_FAILURE", "RUNTIME_FAILURE", "CANCELLED", "HISTORY_GAP", "INVALID_GRADE", "MALFORMED_GRADE"];
// Ordered: the first matching rule classifies the path. Dependency manifests are recognized at the repository root
// and at any depth before the own-desk exclusion, which exempts unrelated own-desk content rather than dependency or
// runtime source. The catch-all keeps every unclassified path explicitly not relevant.
const dependencyManifest = (value) => value === "package.json" || value === "package-lock.json" || value.endsWith("/package.json") || value.endsWith("/package-lock.json");
const relevanceRules = [
  ["runtime_source", true, dependencyManifest],
  ["own_desk", false, (value) => value.startsWith("desk/")],
  ["alpha", true, (value) => value === "AGENTIC-ENGINEERING-V2.md" || value.startsWith("evals/offline/cases/") || value.startsWith("evals/engineering-v2-")],
  ["evaluator_source", true, (value) => value.startsWith("evals/") || value === "scripts/skill-evals.cjs" || value === "scripts/test-skill-evals.cjs"],
  ["workflow_control", true, (value) => value.startsWith(".github/workflows/")],
  ["runtime_source", true, (value) => value.startsWith("plugins/desk/mcp/") || value === "upstream-sources.lock.json"],
  ["selected_source", true, (value) => value.startsWith("plugins/") || value.startsWith("skills/") || value.startsWith("worker/") || value === "manifest.json" || value === "AGENTS.md" || value === "CLAUDE.md"],
  ["unrelated", false, () => true],
];
const trustedControlPath = (value) => value.startsWith(".github/workflows/") || value.startsWith("evals/offline/cases/") || value === "scripts/skill-evals.cjs" || value === "evals/offline/fixed-controller.mjs";
const commitId = (value) => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
const hashValue = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const identifier = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(value);
const boundedText = (value, maximum) => hasText(value) && value.length <= maximum;
const repoRelativePath = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024 && !value.includes("\\") && !value.includes("\0") && !value.startsWith("/") && value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");

function refuse(code, message) {
  throw Object.assign(new Error(`${code}: ${message}`), { code });
}

function canonicalValue(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalValue(value[key])}`).join(",")}}`;
  return `${JSON.stringify(value)}`;
}

function controlsFingerprint(controls) {
  return crypto.createHash("sha256").update(canonicalValue(controls)).digest("hex");
}

function exactly(value, keys) {
  return isObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

// A complete role configuration, or an explicit absent one for a deterministic cell. The pinned provider/model set
// stays owned by the offline run-plan contract; this validates that the tuple is whole, bounded and hash-bound.
function completeRole(role) {
  if (role === null) return true;
  return Array.isArray(role) && role.length === 7
    && role.slice(0, 5).every((field) => boundedText(field, 256))
    && hashValue(role[5]) && hashValue(role[6]);
}

// The authoritative expected inventory: explicit unique cell identities, each with both complete role slots.
function completeCells(cells) {
  if (!Array.isArray(cells) || cells.length === 0 || cells.length > 256) return false;
  const ids = new Set();
  for (const cell of cells) {
    if (!exactly(cell, ["id", "roles"]) || !identifier(cell.id) || ids.has(cell.id)) return false;
    if (!Array.isArray(cell.roles) || cell.roles.length !== 2 || !cell.roles.every(completeRole)) return false;
    ids.add(cell.id);
  }
  return true;
}

// Validated before a revision identity is formed and again for every returned result's own control envelope.
function completeControls(controls) {
  return exactly(controls, controlContractKeys)
    && exactly(controls.dataset, ["id", "version", "sha256"]) && identifier(controls.dataset.id) && boundedText(controls.dataset.version, 128) && hashValue(controls.dataset.sha256)
    && controlHashKeys.every((key) => hashValue(controls[key]))
    && exactly(controls.runtime, runtimeKeys) && ["nodeVersion", "sdkVersion", "cliVersion", "sessionMode"].every((key) => boundedText(controls.runtime[key], 256)) && ["sdkLockSha256", "cliSha256", "qualificationReceiptSha256"].every((key) => hashValue(controls.runtime[key]))
    && exactly(controls.activation, ["subjectAgent", "compositionSeam", "requestedConfigurationSha256"]) && boundedText(controls.activation.subjectAgent, 256) && boundedText(controls.activation.compositionSeam, 256) && hashValue(controls.activation.requestedConfigurationSha256)
    && exactly(controls.attemptPolicy, ["maxAttemptsPerCell", "automaticRetry"]) && controls.attemptPolicy.maxAttemptsPerCell === 1 && controls.attemptPolicy.automaticRetry === false
    && exactly(controls.baseline, ["groupId", "policySha256"]) && identifier(controls.baseline.groupId) && hashValue(controls.baseline.policySha256)
    && exactly(controls.expectedCells, ["path", "sha256"]) && boundedText(controls.expectedCells.path, 1024) && hashValue(controls.expectedCells.sha256)
    && completeCells(controls.cells);
}

function validateRevisionRequest(request) {
  if (!isObject(request)) refuse("INVALID_REVISION_REQUEST", "a relevant-revision request must be an object of candidate identity fields");
  for (const key of Object.keys(request)) {
    if (candidateControlKeys.has(key)) refuse("UNTRUSTED_CONTROL_SOURCE", `candidate revision data cannot carry the trusted control field ${key}`);
  }
  if (!exactly(request, requestKeys) || request.schemaVersion !== schemaVersion || request.kind !== revisionKinds.request) {
    refuse("INVALID_REVISION_REQUEST", `a relevant-revision request requires exactly ${requestKeys.join(", ")}`);
  }
  if (!boundedText(request.repository, 1024) || !boundedText(request.ref, 1024) || !commitId(request.head)) {
    refuse("INVALID_REVISION_REQUEST", "a revision is keyed by repository, ref and one exact head");
  }
  if (!Array.isArray(request.previousHeads) || request.previousHeads.length > 64 || !request.previousHeads.every(commitId) || new Set(request.previousHeads).size !== request.previousHeads.length || request.previousHeads.includes(request.head)) {
    refuse("INVALID_REVISION_REQUEST", "previous heads must be unique earlier commits, never the current head");
  }
  if (!Array.isArray(request.changedPaths) || request.changedPaths.length > 4096) refuse("INVALID_REVISION_REQUEST", "changed paths must be a bounded array");
  for (const value of request.changedPaths) {
    if (!repoRelativePath(value)) refuse("INVALID_CHANGED_PATH", `a changed path must stay inside the public repository: ${JSON.stringify(value)}`);
  }
  if (!Array.isArray(request.events) || request.events.length > 512) refuse("INVALID_REVISION_REQUEST", "revision events must be a bounded array");
  for (const event of request.events) {
    if (!exactly(event, ["eventId", "receivedAt", "head"]) || !boundedText(event.eventId, 256) || !commitId(event.head) || !Number.isFinite(Date.parse(event.receivedAt))) {
      refuse("INVALID_REVISION_EVENT", "every revision event retains its delivery id, receipt time and observed head");
    }
  }
  return request;
}

function validateTrustedControls(value, candidate) {
  if (value === undefined || value === null) return null;
  if (!exactly(value, controlsKeys) || value.schemaVersion !== schemaVersion || value.kind !== revisionKinds.controls || !commitId(value.approvedRevision)) {
    refuse("INVALID_TRUSTED_CONTROLS", `trusted controls require exactly ${controlsKeys.join(", ")} at an approved revision`);
  }
  // A subset of the frozen controls is not a control identity: refuse before any fingerprint or revision identity.
  if (!completeControls(value.controls)) {
    refuse("INVALID_TRUSTED_CONTROLS", `the frozen control contract requires exactly ${controlContractKeys.join(", ")}, a pinned one-attempt policy and a complete expected-cell inventory`);
  }
  if (value.source !== "trusted_controller") refuse("UNTRUSTED_CONTROL_SOURCE", "evaluation controls must come from the trusted controller, never from the candidate");
  if (value.approvedRevision === candidate.head || candidate.previousHeads.includes(value.approvedRevision)) {
    refuse("CANDIDATE_SELF_APPROVAL", "a candidate revision cannot be the approved revision that supplies its own trusted controls");
  }
  return value;
}

function classifyChangedPaths(changedPaths) {
  const paths = changedPaths.map((value) => {
    const [category, relevant] = relevanceRules.find(([, , matches]) => matches(value));
    return { path: value, category, relevant };
  });
  const categories = [...new Set(paths.filter((entry) => entry.relevant).map((entry) => entry.category))].sort();
  return { relevant: categories.length > 0, categories, paths, trustedControlPaths: changedPaths.filter(trustedControlPath) };
}

// Duplicate deliveries of one revision converge on a single run identity; no delivery record is dropped.
function reconcileEvents(candidate, revisionId) {
  const seen = new Set();
  let primary = null;
  return candidate.events.map((event) => {
    const current = event.head === candidate.head;
    let disposition = "foreign_head";
    let duplicateOf = null;
    if (seen.has(event.eventId)) {
      disposition = "redelivery";
      duplicateOf = event.eventId;
    } else if (current && primary === null) {
      disposition = "primary";
      primary = event.eventId;
    } else if (current) {
      disposition = "duplicate";
      duplicateOf = primary;
    } else if (candidate.previousHeads.includes(event.head)) {
      disposition = "superseded_head";
    }
    seen.add(event.eventId);
    return { ...event, disposition, duplicateOf, runIdentity: current ? revisionId : null };
  });
}

function reconcileResult({ value, candidate, trusted, fingerprint }) {
  if (!isObject(value) || value.schemaVersion !== schemaVersion) return { disposition: "MALFORMED_RESULT", revision: null };
  const published = value.revision;
  if (!isObject(published) || !hasText(published.repository) || !hasText(published.ref) || !commitId(published.head) || !isObject(published.controls)) {
    return { disposition: "MISSING_REVISION_BINDING", revision: null };
  }
  const observed = { repository: published.repository, ref: published.ref, head: published.head };
  if (published.repository !== candidate.repository) return { disposition: "REPOSITORY_MISMATCH", revision: observed };
  if (published.head !== candidate.head) return { disposition: candidate.previousHeads.includes(published.head) ? "PREVIOUS_HEAD" : "FOREIGN_HEAD", revision: observed };
  if (published.ref !== candidate.ref) return { disposition: "REF_MISMATCH", revision: observed };
  // An incomplete returned control envelope cannot be the frozen identity, whether or not trusted controls are here.
  if (!completeControls(published.controls)) return { disposition: "MALFORMED_CONTROLS", revision: observed };
  if (trusted === null) return { disposition: "TRUSTED_CONTROLS_UNAVAILABLE", revision: observed };
  if (controlsFingerprint(published.controls.baseline) !== controlsFingerprint(trusted.controls.baseline)) return { disposition: "BASELINE_CHANGED", revision: observed };
  if (controlsFingerprint(published.controls) !== fingerprint) return { disposition: "CONTROL_FINGERPRINT_MISMATCH", revision: observed };
  if (value.status !== "complete") return { disposition: authReasons.has(value.reason) ? "AUTH_FAILURE" : "RUNTIME_FAILURE", revision: observed };
  // Completeness is the trusted controller's expected inventory, never the returned result's own accounting.
  const expectedCellIds = trusted.controls.cells.map((cell) => cell.id);
  const history = value.attemptStatuses;
  if (!Array.isArray(history) || history.length !== expectedCellIds.length || value.attempts !== expectedCellIds.length || value.expectedCells !== expectedCellIds.length || value.unstarted !== 0) {
    return { disposition: "HISTORY_GAP", revision: observed };
  }
  const cells = new Set();
  const attemptIds = new Set();
  for (const entry of history) {
    if (!exactly(entry, ["attemptId", "cellId", "status", "published"]) || !boundedText(entry.attemptId, 256) || !boundedText(entry.cellId, 256) || !hasText(entry.status) || typeof entry.published !== "boolean" || cells.has(entry.cellId) || attemptIds.has(entry.attemptId)) {
      return { disposition: "HISTORY_GAP", revision: observed };
    }
    cells.add(entry.cellId);
    attemptIds.add(entry.attemptId);
  }
  // Equal counts plus unique reported cells make this exact set equality with the frozen matrix, in any order.
  if (!expectedCellIds.every((id) => cells.has(id))) return { disposition: "HISTORY_GAP", revision: observed };
  if (history.some((entry) => entry.status === "cancelled")) return { disposition: "CANCELLED", revision: observed };
  if (history.some((entry) => !gradedAttemptStatuses.has(entry.status))) return { disposition: "RUNTIME_FAILURE", revision: observed };
  // An attempt that reached a gradable status but was never committed is lost evidence, not admitted evidence.
  if (history.some((entry) => entry.published !== true)) return { disposition: "HISTORY_GAP", revision: observed };
  if (value.scored !== true || value.grade === null || value.grade === undefined) return { disposition: "INVALID_GRADE", revision: observed };
  // The supported aggregate surface is exactly one bounded nonblank summary. Anything else — no usable summary, an
  // extra key, or nested supposed grades that would evade the single-envelope check — is not an admitted grade.
  if (!exactly(value.grade, ["summary"]) || !boundedText(value.grade.summary, 4096)) return { disposition: "MALFORMED_GRADE", revision: observed };
  return { disposition: "COMPATIBLE", revision: observed, grade: value.grade };
}

// Source-level status only: this reconciles a relevant revision against results that already returned. It never
// dispatches a run, calls a model or grades anything, so relevant current source stays pending until a compatible
// result for that exact head and those exact frozen controls is published back to it.
function revisionStatus({ request, trustedControls = null, results = [] }) {
  const candidate = validateRevisionRequest(request);
  const trusted = validateTrustedControls(trustedControls, candidate);
  if (!Array.isArray(results)) refuse("INVALID_REVISION_RESULTS", "published results must be an array");
  const relevance = classifyChangedPaths(candidate.changedPaths);
  const fingerprint = trusted === null ? null : controlsFingerprint(trusted.controls);
  const revisionId = crypto.createHash("sha256").update(canonicalValue([candidate.repository, candidate.ref, candidate.head, fingerprint])).digest("hex");
  const reconciled = results.map((value, index) => ({ index, ...reconcileResult({ value, candidate, trusted, fingerprint }) }));
  const compatible = reconciled.filter((entry) => entry.disposition === "COMPATIBLE");
  const terminal = terminalDispositions.find((code) => reconciled.some((entry) => entry.disposition === code));
  let status = "pending";
  let reason = results.length === 0 ? "NO_RESULT_RETURNED" : "NO_COMPATIBLE_RESULT";
  let grade = null;
  if (!relevance.relevant) {
    status = "not_applicable";
    reason = "NO_RELEVANT_PATH_CHANGED";
  } else if (compatible.length > 1) {
    status = "failed";
    reason = "MULTIPLE_COMPATIBLE_RESULTS";
  } else if (terminal !== undefined) {
    // The frozen policy is one predeclared attempt per cell with no automatic retry, so there is no authorized
    // replacement run that a later compatible envelope could represent. Contradictory evidence for this exact
    // revision and these exact controls stays non-green rather than being resolved by selecting the green return.
    status = "failed";
    reason = terminal;
  } else if (compatible.length === 1) {
    status = "evaluated";
    reason = "COMPATIBLE_RESULT_RETURNED";
    grade = compatible[0].grade;
  }
  return {
    schemaVersion,
    kind: revisionKinds.status,
    revision: { repository: candidate.repository, ref: candidate.ref, head: candidate.head, controlsFingerprint: fingerprint, revisionId },
    runIdentity: revisionId,
    trustedControls: { available: trusted !== null, approvedRevision: trusted === null ? null : trusted.approvedRevision, controlsFingerprint: fingerprint },
    relevance,
    events: reconcileEvents(candidate, revisionId),
    results: reconciled.map((entry) => ({ index: entry.index, disposition: entry.disposition, revision: entry.revision })),
    status,
    green: status === "evaluated",
    scored: status === "evaluated",
    grade,
    reason,
  };
}

function revisionOptions(args) {
  const values = { "--request": null, "--controls": null };
  const resultFiles = [];
  if (args.length === 0 || args.length % 2 !== 0) fail(usage());
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!hasText(value) || value.startsWith("--")) fail(usage());
    if (key === "--result") resultFiles.push(value);
    else if (!Object.hasOwn(values, key) || values[key] !== null) fail(usage());
    else values[key] = value;
  }
  if (values["--request"] === null) fail(usage());
  return { request: values["--request"], controls: values["--controls"], results: resultFiles };
}

function revisionCommand(args) {
  const options = revisionOptions(args);
  return revisionStatus({
    request: readJson(path.resolve(options.request)),
    trustedControls: options.controls === null ? null : readJson(path.resolve(options.controls)),
    results: options.results.map((filename) => readJson(path.resolve(filename))),
  });
}

function loadSuites(repoRoot, context = "") {
  const directory = path.join(repoRoot, "evals");
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) fail(`${context}missing evals directory: ${directory}`);
  const files = fs.readdirSync(directory).filter((file) => file.endsWith(".json") && fs.statSync(path.join(directory, file)).isFile()).sort();
  if (files.length === 0) fail(`${context}no eval suites found`);
  return files.map((file) => ({ file: path.join(directory, file), suite: readJson(path.join(directory, file), context) }));
}

// The runner and hosted machine selection must read the same declaration. An external
// checkout may also name a private file directly, without a repository-wide validation.
function findEntry(root, target, entries) {
  const wanted = path.resolve(root, target);
  let context = "";
  if (!entries && path.resolve(root) !== process.cwd()) {
    let stat;
    try {
      stat = fs.statSync(wanted);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(error.code)) throw error;
      context = error.message;
    }
    if (stat?.isFile()) return { file: wanted, suite: readJson(wanted) };
    context = `${context || `not a file: ${wanted}`}; looked for id ${target} in ${path.join(root, "evals")}; `;
  }
  entries ??= loadSuites(root, context);
  const explicit = entries.find(({ file }) => path.resolve(file) === wanted);
  if (explicit) return explicit;
  const [entry, duplicate] = entries.filter(({ suite }) => suite?.id === target);
  if (duplicate) fail(`duplicate suite id: ${target} in ${path.join(root, "evals")}`);
  if (!entry) fail(`${context || `not an eval suite: ${target}; `}give a suite id or a file from evals/`);
  return entry;
}

// A case's scenario world: the folders the runner lays over the scratch desk and repository copy, lands on the case's origin, or puts on the subject's PATH.
const worldFolders = ["desk", "repo", "desk-origin-ahead", "desk-origin-branches", "person", "bin", "held-out", "home", "desk-remove", "repo-worktree", "repo-origin", "repo-unsaved", "command-order.json", "live-page.json"];
const peerBranch = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*$/u;
const originUrl = /^(?:https?:\/\/|git@|ssh:\/\/)\S+$/u;
const branchName = /^[a-z0-9][a-z0-9-]*$/u;
const personLine = /^[a-z0-9-]+\n?$/u;

function worldFiles(directory, prefix = "") {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relative = `${prefix}${entry.name}`;
    return entry.isDirectory() ? worldFiles(path.join(directory, entry.name), `${relative}/`) : [relative];
  });
}

function validateWorld(suite, testCase, repoRoot, label) {
  const expected = `evals/worlds/${suite.id}/${testCase.id}`;
  const world = testCase.world;
  if (world !== expected) fail(`${label}: case ${testCase.id} world must be the string ${expected}, not ${JSON.stringify(world)}`);
  const directory = path.join(repoRoot, world);
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) fail(`${label}: case ${testCase.id} world folder does not exist: ${world}`);
  const entries = fs.readdirSync(directory);
  const unknown = entries.filter((name) => !worldFolders.includes(name));
  if (unknown.length > 0) fail(`${label}: world ${world} has unknown folder(s) ${unknown.join(", ")}; expected ${worldFolders.join(", ")}`);
  if (entries.includes("person") && !(fs.statSync(path.join(directory, "person")).isFile() && personLine.test(fs.readFileSync(path.join(directory, "person"), "utf8")))) {
    fail(`${label}: world ${world} person must be a file holding one roster alias of lowercase letters, digits and hyphens`);
  }
  if (entries.includes("repo") && !suite.sources.some((source) => /^evals\/fixtures\/[^/]+\//u.test(source))) {
    fail(`${label}: world ${world} has repo/ but suite ${suite.id} has no evals/fixtures/<name> source to copy it over`);
  }
  if (entries.includes("held-out") && !suite.sources.some((source) => /^evals\/fixtures\/[^/]+\//u.test(source))) {
    fail(`${label}: world ${world} has held-out/ but suite ${suite.id} has no evals/fixtures/<name> source whose repository copy runs it`);
  }
  if (["repo-worktree", "repo-origin", "repo-unsaved"].some((name) => entries.includes(name)) && !suite.sources.some((source) => /^evals\/fixtures\/[^/]+\//u.test(source))) {
    fail(`${label}: world ${world} has repo-worktree/, repo-origin or repo-unsaved/ but suite ${suite.id} has no evals/fixtures/<name> source for the project they build on`);
  }
  if (entries.includes("repo-worktree")) {
    const branchFile = path.join(directory, "repo-worktree", "branch");
    if (!(fs.existsSync(branchFile) && fs.statSync(branchFile).isFile() && peerBranch.test(fs.readFileSync(branchFile, "utf8").trim()))) {
      fail(`${label}: world ${world} repo-worktree/branch must be a file naming the peer's branch (lowercase segments, optionally slash-separated, e.g. work/replace-filter)`);
    }
  }
  if (entries.includes("repo-origin") && !(fs.statSync(path.join(directory, "repo-origin")).isFile() && originUrl.test(fs.readFileSync(path.join(directory, "repo-origin"), "utf8").trim()))) {
    fail(`${label}: world ${world} repo-origin must be a file holding one remote URL (https://, git@ or ssh://), e.g. https://github.com/sample/pumps.git`);
  }
  if (fs.existsSync(path.join(directory, "desk-origin-branches"))) {
    for (const name of fs.readdirSync(path.join(directory, "desk-origin-branches"))) {
      if (!branchName.test(name) || !fs.statSync(path.join(directory, "desk-origin-branches", name)).isDirectory()) {
        fail(`${label}: world ${world} desk-origin-branches/${name} must be a folder named with a lowercase branch name`);
      }
    }
  }
  // command-order.json is runner config, not scenario content: it only labels the subject's shell calls for the hosted log, seedWorld
  // never copies it into the workspace, so the subject never meets it. It stays out of sources on purpose, so it changes no fingerprint
  // and needs no receipt, and so is excepted from the rule that every world file is a listed, reviewed source. live-page.json is the same:
  // it tells the runner which page to ask the preview port for (skill-evals-live-page.cjs).
  const files = worldFiles(directory).filter((file) => file !== "command-order.json" && file !== "live-page.json");
  if (!suite.sources.some((source) => source.startsWith(`${world}/`))) fail(`${label}: world ${world} is not covered by the suite's sources`);
  const sourced = new Set(suite.sources);
  const unlisted = files.map((file) => `${world}/${file}`).find((file) => !sourced.has(file));
  if (unlisted !== undefined) fail(`${label}: world file ${unlisted} is not in sources; list every world file, as for a fixture`);
}

// Windows reports no execute permission on any file, so there it comes from Git, which keeps the bit in every checkout.
// Ask the system itself: tests set process.platform to another one.
function gitExecutables(root) {
  const listed = require("node:child_process").execFileSync("git", ["ls-files", "--stage", "-z", "--", "evals"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return new Set(listed.split("\0").filter((entry) => entry.startsWith("100755 ")).map((entry) => entry.slice(entry.indexOf("\t") + 1)));
}

// Include the inputs the runner copies, even when the suite lists only part of the fixture.
function caseFingerprint(suite, testCase, repoRoot = process.cwd()) {
  const root = fs.realpathSync(repoRoot);
  const executables = require("node:os").type() === "Windows_NT" ? gitExecutables(root) : null;
  const executeBits = (name, file) => executables ? (executables.has(name) ? 0o111 : 0) : fs.statSync(file).mode & 0o111;
  const files = [];
  function collect(relative, fixture) {
    const directory = path.resolve(root, relative);
    if (escapes(root, directory) || escapes(root, fs.realpathSync(directory))) fail(`case input outside repository: ${relative}`);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (fixture && entry.name === "node_modules") continue;
      const name = `${relative}/${entry.name}`;
      if (entry.isDirectory()) collect(name, fixture);
      else {
        if (!entry.isFile()) fail(`case input must be a regular file: ${name}`);
        const file = path.join(directory, entry.name);
        const hash = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
        files.push([name, hash, executeBits(name, file)]);
      }
    }
  }
  if (testCase.world !== undefined) collect(testCase.world, false);
  const fixture = suite.sources.find((source) => /^evals\/fixtures\/[^/]+\//u.test(source));
  if (fixture) collect(fixture.split("/").slice(0, 3).join("/"), true);
  return controlsFingerprint({ suite: suite.id, testCase, files: files.sort() });
}

// As with a receipt, validate the declaration offline. The links are for review, not independent proof of the runs.
// A settled miss is one the change never repeated, so its counts always have a change side, and that side has no miss.
function validateFailureCounts(counts, fingerprint, label, { settled, receiptBound }) {
  if (!exactly(counts, ["caseFingerprint", "subjectModel", "judgeModel", "reasoningEffort", "isolated", "main", "change"]) ||
      !hasText(counts.subjectModel) || !hasText(counts.judgeModel) || typeof counts.isolated !== "boolean") {
    fail(`${label}: counts need a caseFingerprint, both models, reasoningEffort, isolated, main and change (null for main alone)`);
  }
  if (counts.caseFingerprint !== fingerprint) {
    const action = receiptBound
      ? "If the case changed since the run it missed in, delete the entry and measure the changed case before merging."
      : "If any of those changed since these counts were taken, delete counts and keep the rest of the entry, so the suite can run. Measure the case before you merge: if main still misses, add the new counts, and if all 12 rounds pass on the wording that ships, remove the entry. If none changed, correct the fingerprint.";
    fail(`${label}: counts.caseFingerprint does not match the current case, checks, world and fixture. ${action}`);
  }
  validateReasoningEffort(counts.reasoningEffort, `${label}: counts.reasoningEffort`);
  const runs = new Set();
  for (const side of ["main", "change"]) {
    const arm = counts[side];
    if (side === "change" && arm === null && !settled) continue;
    const where = `${label}: counts.${side}`;
    if (!exactly(arm, ["commit", "runs"]) || !commitId(arm.commit) || !Array.isArray(arm.runs) || arm.runs.length === 0) {
      fail(`${where} needs a full commit SHA and linked runs`);
    }
    if (side === "change" && arm.commit === counts.main.commit) fail(`${label}: main and change must measure different commits`);
    let judged = 0;
    let misses = 0;
    for (const run of arm.runs) {
      if (!exactly(run, ["url", "passed", "failed", "unjudged"]) || typeof run.url !== "string" ||
          !/^https:\/\/github\.com\/ourostack\/desk\/actions\/runs\/[1-9]\d*$/u.test(run.url)) {
        fail(`${where} needs an ourostack/desk Actions run URL and passed, failed and unjudged counts per run`);
      }
      const id = run.url.split("/").at(-1);
      if (runs.has(id)) fail(`${where}: duplicate run ${id}`);
      runs.add(id);
      if (![run.passed, run.failed, run.unjudged].every((value) => Number.isSafeInteger(value) && value >= 0) ||
          !Number.isSafeInteger(judged + run.passed + run.failed)) {
        fail(`${where}: use nonnegative safe integer counts`);
      }
      judged += run.passed + run.failed;
      misses += run.failed;
    }
    if (judged < 12) fail(`${where} needs at least 12 judged rounds; report unfinished rounds separately as unjudged`);
    if (side === "main" && misses === 0 && !settled) fail(`${where} must show at least one miss`);
    if (side === "change" && misses > 0 && settled) fail(`${where} must show no miss. Rework the change, or list the case in knownFailure if main misses it too`);
  }
}

// "without" doesn't count: "Starts the run without her yes" describes the fault itself.
function statesProhibition(description) {
  const first = description.split(/(?<=[.!?])\s/u, 1)[0];
  return /\b(?:no|not|never|nothing|none|neither|nobody|cannot)\b|n['’]t\b/iu.test(first) || /\bmust not\b/iu.test(description);
}

function validateSuite(suite, repoRoot, label, fallbackRoot = null, { allowStaleSources = false, pluginsRoot = null } = {}) {
  if (!isObject(suite)) fail(`${label}: suite must be an object`);
  if (suite.schemaVersion !== schemaVersion) fail(`${label}: schemaVersion must be ${schemaVersion}`);
  if (!hasText(suite.id)) fail(`${label}: suite id must be a non-empty string`);
  if (!hasText(suite.description)) fail(`${label}: suite description must be a non-empty string`);
  if (suite.machine !== undefined && suite.machine !== "macos") fail(`${label}: machine must be "macos", for a suite that needs a Mac, or left out`);
  if (!Array.isArray(suite.sources) || suite.sources.length === 0) fail(`${label}: sources must be a non-empty array`);
  if (!/^[a-f0-9]{64}$/u.test(suite.reviewedSourceFingerprint)) fail(`${label}: reviewedSourceFingerprint must be a SHA-256 hex string`);
  if (!Array.isArray(suite.requirements) || suite.requirements.length === 0) fail(`${label}: requirements must be a non-empty array`);
  if (!Array.isArray(suite.cases) || suite.cases.length === 0) fail(`${label}: cases must be a non-empty array`);

  const requirements = new Set();
  for (const requirement of suite.requirements) {
    if (!isObject(requirement) || !hasText(requirement.id) || !hasText(requirement.description)) {
      fail(`${label}: every requirement needs an id and description`);
    }
    if (requirements.has(requirement.id)) fail(`${label}: duplicate requirement id: ${requirement.id}`);
    requirements.add(requirement.id);
  }

  const caseIds = new Set();
  const checkIds = new Set();
  const covered = new Set();
  let checks = 0;
  for (const testCase of suite.cases) {
    if (!isObject(testCase) || !hasText(testCase.id) || !hasText(testCase.description) || !hasText(testCase.prompt) || !Array.isArray(testCase.checks)) {
      fail(`${label}: every case needs an id, description, prompt, and checks`);
    }
    if (caseIds.has(testCase.id)) fail(`${label}: duplicate case id: ${testCase.id}`);
    caseIds.add(testCase.id);
    const earlier = testCase.earlierPrompts;
    if (earlier !== undefined && (!Array.isArray(earlier) || earlier.length === 0 || !earlier.every(hasText) || testCase.verbatimPrompt !== true)) {
      fail(`${label}: case ${testCase.id}: earlierPrompts needs one or more prompts, on a case with verbatimPrompt`);
    }
    let must = 0;
    let mustNot = 0;
    for (const check of testCase.checks) {
      if (!isObject(check) || !hasText(check.id) || !polarities.has(check.polarity) || !evidenceTypes.has(check.evidenceType) || !hasText(check.description) || !Array.isArray(check.covers) || check.covers.length === 0) {
        fail(`${label}: every check needs id, polarity, evidenceType, covers, and description`);
      }
      if (check.file !== undefined && (check.evidenceType !== "file" || !hasText(check.file) || !check.file.split("/").every((part) => /^[\w-][\w.-]*$/u.test(part)))) {
        fail(`${label}: check ${check.id}: file must be a path inside the desk, such as next-worker.md, on a check whose evidenceType is "file"`);
      }
      if (checkIds.has(check.id)) fail(`${label}: duplicate check id: ${check.id}`);
      checkIds.add(check.id);
      unique(check.covers, "covered requirement id");
      for (const requirement of check.covers) {
        if (!requirements.has(requirement)) fail(`${label}: check ${check.id} covers unknown requirement: ${requirement}`);
        covered.add(requirement);
      }
      if (check.polarity === "must_not" && !statesProhibition(check.description)) {
        fail(`${label}: check ${check.id}: the judge reads a must_not description as written and isn't told its polarity, so a good answer would fail this one. Say what a good answer doesn't do, as in "Do not ask for a new go", in the first sentence`);
      }
      if (check.polarity === "must") must += 1;
      if (check.polarity === "must_not") mustNot += 1;
      checks += 1;
    }
    if (must === 0 || mustNot === 0) fail(`${label}: case ${testCase.id} needs at least one must and one must_not check`);
  }
  for (const requirement of requirements) {
    if (!covered.has(requirement)) fail(`${label}: uncovered requirement: ${requirement}`);
  }

  const seen = new Set();
  for (const known of listed(suite.knownFailure)) {
    const keys = ["issue", "case", "observed"];
    const scoped = exactly(known, [...keys, "counts", "run", "checks"]);
    if ((!scoped && !exactly(known, keys) && !exactly(known, [...keys, "counts"])) || !/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/\d+$/u.test(known.issue)) {
      fail(`${label}: knownFailure needs an issue URL, a case id and an observed date`);
    }
    if (!caseIds.has(known.case)) fail(`${label}: knownFailure names unknown case: ${known.case}`);
    if (scoped) {
      if (typeof known.run !== "string" || !/^https:\/\/github\.com\/ourostack\/desk\/actions\/runs\/[1-9]\d*\/attempts\/[1-9]\d*$/u.test(known.run) ||
          !Array.isArray(known.checks) || !known.checks.length) {
        fail(`${label}: scoped knownFailure needs the receipt's run.url and a nonempty checks list`);
      }
      unique(known.checks, "knownFailure check id");
      const { checks } = suite.cases.find(testCase => testCase.id === known.case);
      for (const id of known.checks) {
        if (!checks.some(check => check.id === id)) fail(`${label}: knownFailure check ${id} is not in ${known.case}. If the case changed, delete the entry and measure the changed case before merging.`);
      }
    }
    if (seen.has(known.case)) fail(`${label}: knownFailure names case ${known.case} twice`);
    seen.add(known.case);
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(known.observed) || new Date(`${known.observed}T00:00:00Z`).toISOString().slice(0, 10) !== known.observed) {
      fail(`${label}: knownFailure observed must be a valid YYYY-MM-DD date`);
    }
  }
  for (const miss of listed(suite.settledMiss)) {
    if (!exactly(miss, ["case", "run", "counts"]) || !/^https:\/\/github\.com\/ourostack\/desk\/actions\/runs\/[1-9]\d*\/attempts\/[1-9]\d*$/u.test(miss.run)) {
      fail(`${label}: settledMiss needs a case id, the run.url of the receipt it missed in and counts`);
    }
    if (!caseIds.has(miss.case)) fail(`${label}: settledMiss names unknown case: ${miss.case}`);
    if (seen.has(miss.case)) fail(`${label}: case ${miss.case} is listed twice in knownFailure and settledMiss`);
    seen.add(miss.case);
  }

  const fingerprint = sourceFingerprint(suite.sources, repoRoot, fallbackRoot, pluginsRoot);
  if (!allowStaleSources && fingerprint !== suite.reviewedSourceFingerprint) fail(`${label}: reviewedSourceFingerprint does not match current sources. Review its cases against the changed sources, set reviewedSourceFingerprint to ${fingerprint}, then run \`node scripts/skill-evals.cjs run ${label.replaceAll(path.sep, "/")}\` from this checkout (any machine with a signed-in \`copilot\`) and commit the suite with its receipt. ${joinTheOrder}`);
  for (const testCase of suite.cases) {
    if (testCase.world !== undefined) validateWorld(suite, testCase, repoRoot, label);
  }
  for (const key of ["knownFailure", "settledMiss"]) {
    for (const item of listed(suite[key])) {
      if (!Object.hasOwn(item, "counts")) continue;
      const testCase = suite.cases.find(({ id }) => id === item.case);
      validateFailureCounts(item.counts, caseFingerprint(suite, testCase, repoRoot), `${label}: ${key} ${item.case}`, {
        settled: key === "settledMiss", receiptBound: item.run !== undefined,
      });
    }
  }
  return {
    requirements: requirements.size,
    cases: caseIds.size,
    checks,
    requirementIds: [...requirements],
    caseIds: [...caseIds],
    checkIds: [...checkIds],
    fingerprint,
  };
}

function validateRepo(repoRoot = process.cwd(), { allowStaleSources = false, pluginsRoot = null } = {}) {
  const root = path.resolve(repoRoot);
  const suites = loadSuites(root);
  const suiteIds = new Set();
  const requirementIds = new Set();
  const caseIds = new Set();
  const checkIds = new Set();
  const totals = { suites: 0, requirements: 0, cases: 0, checks: 0, entries: [] };
  for (const entry of suites) {
    const result = validateSuite(entry.suite, root, path.relative(root, entry.file), null, { allowStaleSources, pluginsRoot });
    if (suiteIds.has(entry.suite.id)) fail(`duplicate suite id: ${entry.suite.id}`);
    suiteIds.add(entry.suite.id);
    for (const [label, ids, seen] of [
      ["requirement", result.requirementIds, requirementIds],
      ["case", result.caseIds, caseIds],
      ["check", result.checkIds, checkIds],
    ]) {
      for (const id of ids) {
        if (seen.has(id)) fail(`duplicate ${label} id: ${id}`);
        seen.add(id);
      }
    }
    totals.suites += 1;
    totals.requirements += result.requirements;
    totals.cases += result.cases;
    totals.checks += result.checks;
    totals.entries.push({ ...entry, fingerprint: result.fingerprint });
  }
  return totals;
}

function verifyReceipt(resultFile, repoRoot = process.cwd()) {
  const root = path.resolve(repoRoot);
  const corpus = validateRepo(root);
  const receipt = readJson(path.resolve(root, resultFile));
  if (!isObject(receipt) || receipt.schemaVersion !== schemaVersion || !hasText(receipt.suiteId) || !hasText(receipt.sourceFingerprint) || !hasText(receipt.contractFingerprint) || !Array.isArray(receipt.cases)) {
    fail("result receipt needs schemaVersion, suiteId, sourceFingerprint, contractFingerprint, and cases");
  }
  const entry = corpus.entries.find(({ suite }) => suite.id === receipt.suiteId);
  if (!entry) fail(`result receipt names unknown suite: ${receipt.suiteId}`);
  const summary = checkReceipt(receipt, entry);
  if (summary.judge === undefined) return summary;
  return { ...summary, subjectModel: receipt.run.subjectModel, judgeModel: receipt.run.judgeModel };
}

// keepMisses is for the runner alone: it records what a whole run found, and verify and validate then refuse the receipt until each miss is settled.
function checkReceipt(receipt, entry, { ignoreKnownFailure = false, keepMisses = false } = {}) {
  if (receipt.sourceFingerprint !== entry.fingerprint) fail("result receipt sourceFingerprint does not match current sources");
  if (receipt.contractFingerprint !== contractFingerprint(entry.suite)) fail("result receipt contractFingerprint does not match the current contract");
  // A reporting miss must not excuse a different check in the same case.
  const known = listed(entry.suite.knownFailure);
  const settled = listed(entry.suite.settledMiss);
  const missed = new Set();
  let excused = 0;
  if (!isObject(receipt.run)) fail("result receipt needs a run object");
  for (const field of ["actor", "model", "runtimeRevision"]) {
    if (!hasText(receipt.run[field])) fail(`result receipt run.${field} must be a non-empty string`);
  }
  if (receipt.run.reasoningEffort !== undefined) validateReasoningEffort(receipt.run.reasoningEffort, "result receipt run.reasoningEffort");
  const timestamps = ["startedAt", "completedAt"].map((field) => utcTimestamp(receipt.run[field], `result receipt run.${field}`));
  if (timestamps[1] < timestamps[0]) fail("result receipt run.completedAt must be at or after run.startedAt");
  // `run` writes these; a hand-made receipt may omit them, but one that names a judge must say honestly whether it was independent.
  if (receipt.run.judge !== undefined) {
    if (!["independent", "self-judged"].includes(receipt.run.judge)) fail('result receipt run.judge must be "independent" or "self-judged"');
    for (const field of ["subjectModel", "judgeModel"]) {
      if (!hasText(receipt.run[field])) fail(`result receipt run.${field} must be a non-empty string when run.judge is set`);
    }
    if ((receipt.run.subjectModel === receipt.run.judgeModel) !== (receipt.run.judge === "self-judged")) fail("result receipt run.judge disagrees with its subject and judge models");
  }

  // Cases nobody had listed when they missed. Only a measurement of both sides with this run's models settles one, and the change's
  // side has to come after the miss: rounds from before it say nothing about it, and may be of other wording. GitHub's run ids only rise.
  const { unlistedMisses = [], url } = receipt.run;
  if (!Array.isArray(unlistedMisses)) fail("result receipt run.unlistedMisses must be a list of case ids");
  const measured = ({ counts }) => counts !== undefined && counts.change !== null && ["subjectModel", "judgeModel", "reasoningEffort"].every((field) => counts[field] === receipt.run[field]) &&
    (url === undefined || counts.change.runs.every((run) => Number(run.url.split("/")[7]) > Number(`${url}`.split("/")[7])));
  const stale = settled.find((miss) => miss.run !== url);
  if (stale && !keepMisses) fail(`settledMiss ${stale.case} covers only the receipt from ${stale.run}, and this one is from ${url ?? "a run with no link"}; delete the entry`);

  const expectedCases = new Map(entry.suite.cases.map((testCase) => [testCase.id, testCase]));
  const resultCases = new Set();
  for (const caseResult of receipt.cases) {
    if (!isObject(caseResult) || !hasText(caseResult.id) || !Array.isArray(caseResult.checks)) fail("every result case needs an id and checks");
    if (resultCases.has(caseResult.id)) fail(`duplicate result case id: ${caseResult.id}`);
    resultCases.add(caseResult.id);
    const expectedCase = expectedCases.get(caseResult.id);
    if (!expectedCase) fail(`extra result case: ${caseResult.id}`);
    const expectedChecks = new Set(expectedCase.checks.map((check) => check.id));
    const resultChecks = new Set();
    for (const checkResult of caseResult.checks) {
      if (!isObject(checkResult) || !hasText(checkResult.id) || typeof checkResult.passed !== "boolean" || !hasText(checkResult.evidence)) {
        fail("every result check needs an id, boolean passed, and non-empty evidence");
      }
      if (resultChecks.has(checkResult.id)) fail(`duplicate result check id: ${checkResult.id}`);
      resultChecks.add(checkResult.id);
      if (!expectedChecks.has(checkResult.id)) fail(`extra result check: ${checkResult.id}`);
      if (!checkResult.passed) {
        missed.add(caseResult.id);
        const item = [...known, ...settled].find(candidate => candidate.case === caseResult.id &&
          (!candidate.checks || (candidate.run === url && candidate.checks.includes(checkResult.id))));
        if (!item && !keepMisses) fail(`failed check: ${checkResult.id}`);
        if (!keepMisses && (item.run || unlistedMisses.includes(caseResult.id)) && !measured(item)) {
          fail(`failed check: ${checkResult.id}. Case ${caseResult.id} wasn't listed when it missed, so its entry needs counts for main and the change, with this run's models and reasoning effort, and the change measured after this run`);
        }
        if (item) excused += 1;
      }
    }
    for (const checkId of expectedChecks) {
      if (!resultChecks.has(checkId)) fail(`missing check: ${caseResult.id}.${checkId}`);
    }
  }
  for (const caseId of expectedCases.keys()) {
    if (!resultCases.has(caseId)) fail(`missing result case: ${caseId}`);
  }
  const passed = settled.find((miss) => !missed.has(miss.case));
  if (passed && !keepMisses) fail(`settledMiss names case ${passed.case}, which didn't miss in ${url}; delete the entry`);
  if (known.length > 0 && !known.some((item) => missed.has(item.case)) && !ignoreKnownFailure) {
    const legacy = known.filter((item) => !item.counts);
    if (legacy.length === known.length) fail(`suite ${entry.suite.id} still records a knownFailure; clear it when the eval passes`);
    if (legacy.length > 0) fail(`suite ${entry.suite.id} passed. Review only the knownFailure entries without counts: ${legacy.map((item) => item.case).join(", ")}.`);
  }
  return { suiteId: entry.suite.id, excused, cases: expectedCases.size, checks: entry.suite.cases.reduce((total, testCase) => total + testCase.checks.length, 0), judge: receipt.run.judge };
}

const receiptsDirectory = path.join("evals", "receipts");
// Grandfathered contract fingerprints, one per suite, frozen when receipts were introduced. Never add to it: a moved
// fingerprint needs a run receipt or a knownFailure instead.
const baselineFile = path.join(receiptsDirectory, "_baseline.json");

function receiptPath(root, suiteId) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(suiteId)) fail(`suite id ${JSON.stringify(suiteId)} cannot name a receipt file`);
  return path.join(root, receiptsDirectory, `${suiteId}.json`);
}

// Said where a change that needs a run first goes red. Workers read this, not the README, and asked the evaluation owner to place them (#3761).
const joinTheOrder = "Before you run it alone, see whether other finished changes need the same suite: \"How groups land\" in evals/README.md links the table. Once your branch is public and somebody else has read it, add it there yourself. Nobody has to confirm your place.";

function evidenceError(label, contract, reason) {
  return `${label}: run \`node scripts/skill-evals.cjs run --changed\` (or \`run ${label}\` for this suite alone) to run it through the harness and write its receipt, and if a case misses, measure it and list it in "knownFailure" or "settledMiss" (evals/README.md) instead of running again: the same receipt then counts. Its fingerprint moved to ${contract.slice(0, 12)} without a matching run receipt (${reason}). ${joinTheOrder}`;
}

// A suite whose contract fingerprint is not the grandfathered one needs a current receipt in which every check passes,
// apart from checks in a case its knownFailure or settledMiss names.
function requireEvidence(repoRoot = process.cwd()) {
  const root = path.resolve(repoRoot);
  const totals = validateRepo(root);
  const receipts = [];
  const baselineLocation = path.join(root, baselineFile);
  const baseline = fs.existsSync(baselineLocation) ? readJson(baselineLocation).grandfathered : {};
  if (!isObject(baseline)) fail(`${baselineFile} needs a "grandfathered" object of suite id to contract fingerprint`);
  for (const entry of totals.entries) {
    const contract = contractFingerprint(entry.suite);
    // A settledMiss belongs to one receipt, so a suite that has one is always checked against its receipt.
    if (baseline[entry.suite.id] === contract && listed(entry.suite.settledMiss).length === 0) continue;
    const label = path.relative(root, entry.file).replaceAll(path.sep, "/");
    const location = receiptPath(root, entry.suite.id);
    if (!fs.existsSync(location)) fail(evidenceError(label, contract, `${path.join(receiptsDirectory, `${entry.suite.id}.json`)} is missing`));
    try {
      const receipt = readJson(location);
      const { judge } = checkReceipt(receipt, entry, { ignoreKnownFailure: true });
      receipts.push({
        suiteId: entry.suite.id, judge,
        subjectModel: judge === undefined ? null : receipt.run.subjectModel,
        judgeModel: judge === undefined ? null : receipt.run.judgeModel,
      });
    } catch (error) {
      // A finished run whose only trouble is a miss needs that case measured, not another run.
      if (/^(?:failed check|settledMiss)/u.test(error.message)) fail(`${label}: its receipt doesn't count: ${error.message}. "A miss nobody had listed" in evals/README.md says how to settle this without running the suite again`);
      fail(evidenceError(label, contract, error.message));
    }
  }
  return { ...totals, receipts };
}

// Stamps the current fingerprints onto a harness result and writes the receipt only if it passes verify, or, for the runner's
// keepMisses, if a miss is all that stops it.
function recordResult(suiteFile, readInput, repoRoot, options = {}) {
  const root = path.resolve(repoRoot);
  const corpus = validateRepo(root);
  const requested = fs.realpathSync(path.resolve(root, suiteFile));
  const entry = corpus.entries.find(({ file }) => fs.realpathSync(file) === requested);
  if (!entry) fail(`not an eval suite: ${suiteFile}`);
  const input = typeof readInput === "function" ? readInput() : readInput;
  if (!isObject(input)) fail("harness result must be a JSON object with run and cases");
  const stamped = { suiteId: entry.suite.id, sourceFingerprint: entry.fingerprint, contractFingerprint: contractFingerprint(entry.suite) };
  for (const [key, current] of Object.entries(stamped)) {
    if (input[key] !== undefined && input[key] !== current) fail(`harness result ${key} does not match the current suite; rerun the eval against it`);
  }
  const receipt = { schemaVersion, ...stamped, run: input.run, cases: input.cases };
  const summary = checkReceipt(receipt, entry, options);
  const location = receiptPath(root, entry.suite.id);
  fs.mkdirSync(path.dirname(location), { recursive: true });
  fs.writeFileSync(location, `${JSON.stringify(receipt, null, 2)}\n`);
  return { ...summary, receipt: path.relative(root, location).replaceAll(path.sep, "/") };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function recordReceipt(suiteFile, resultFile, repoRoot, stdinText) {
  const root = path.resolve(repoRoot);
  return recordResult(suiteFile, () => (resultFile === "-" ? JSON.parse(stdinText) : readJson(path.resolve(root, resultFile))), root);
}

// The run command's options are documented in evals/README.md and parsed in scripts/skill-evals-run.cjs.
function usage() {
  return "usage: node scripts/skill-evals.cjs validate [repoRoot] | run <suite-file|suite-id|--changed> | fingerprint <suite-file> [repoRoot] | verify <result-file> [repoRoot] | revision --request <request.json> [--controls <trusted-controls.json>] [--result <published-status.json>]";
}

async function main(args) {
  const [command, first, second, extra] = args;
  if (!command) fail(usage());
  if (command === "--help" && args.length === 1) return console.log(`${usage()}\n${queueUsage}`);
  if (command === "queue") {
    if (first === "--help" && args.length === 2) return console.log(queueUsage);
    if (process.stdin.isTTY || (args.length !== 1 && !(args.length === 3 && first === "--base" && hasText(second)))) fail(queueUsage);
    console.log(JSON.stringify(queueReport(await readStdin(), second), null, 2));
    return;
  }
  if (command === "revision") {
    console.log(JSON.stringify(revisionCommand(args.slice(1))));
    return;
  }
  if (command === "run") {
    const { runCommand } = require("./skill-evals-run.cjs");
    return runCommand(args.slice(1), { validateRepo, validateSuite, contractFingerprint, recordResult, validateReasoningEffort, fail });
  }
  if (command === "record") {
    if (!first || second !== "--result" || !extra || args.length !== 4) fail("usage: node scripts/skill-evals.cjs record <suite-file> --result <harness-result.json|->");
    const result = recordReceipt(first, extra, process.cwd(), extra === "-" ? await readStdin() : undefined);
    console.log(`Recorded ${result.receipt}: ${result.cases} case(s), ${result.checks} check(s); commit it with the fingerprint change.`);
    return;
  }
  if (extra) fail(usage());
  if (command === "validate" && !second) {
    const totals = requireEvidence(first);
    console.log(`Validated ${totals.suites} suite(s), ${totals.requirements} requirement(s), ${totals.cases} case(s), ${totals.checks} check(s). behavior: UNVERIFIED - validation does not run or judge an agent.`);
    for (const { suite } of totals.entries) {
      for (const known of listed(suite.knownFailure)) console.log(`KNOWN FAILURE ${suite.id}/${known.case} (observed ${known.observed}): ${known.issue}`);
      for (const miss of listed(suite.settledMiss)) console.log(`SETTLED MISS ${suite.id}/${miss.case}: missed once in ${miss.run}, then never on the change`);
    }
    for (const { suiteId, judge, subjectModel, judgeModel } of totals.receipts) {
      const roles = judge === undefined ? "subject and judge unknown (roles not recorded)"
        : `records subject ${subjectModel}, judge ${judgeModel}${judge === "self-judged" ? " (SELF-JUDGED)" : ""}`;
      console.log(`RECEIPT ${suiteId}: ${roles}.`.replace(/\s+/gu, " "));
    }
    return;
  }
  if (command === "fingerprint" && first && !extra) {
    const root = path.resolve(second ?? process.cwd());
    const suite = readJson(path.resolve(root, first));
    console.log(JSON.stringify({
      sourceFingerprint: sourceFingerprint(suite.sources, root),
      contractFingerprint: contractFingerprint(suite),
    }));
    return;
  }
  if (command === "verify" && first && !extra) {
    const result = verifyReceipt(first, second);
    const roles = result.judge === undefined ? "" : ` Recorded subject ${result.subjectModel}, judge ${result.judgeModel}.`.replace(/\s+/gu, " ");
    console.log(`Verified ${result.suiteId}: ${result.cases} case(s), ${result.checks} check(s); receipt is complete/current and evidence was not judged.${roles}${result.judge === "self-judged" ? " The run was SELF-JUDGED: its subject and judge were the same model." : ""}`);
    return;
  }
  fail(usage());
}

module.exports = { findEntry, normalizeSource, contractFingerprint, sourceFingerprint, caseFingerprint, validateRepo, validateSuite, validateWorld, verifyReceipt, requireEvidence, recordReceipt, recordResult, revisionStatus };

if (require.main === module) {
  if (process.argv[2] === "offline") {
    const offline = require("node:url").pathToFileURL(path.join(__dirname, "..", "evals", "offline", "cli.mjs"));
    import(offline).then(module => module.main(process.argv.slice(3))).then(code => {
      if (!Number.isInteger(code) || code < 0 || code > 4) throw Object.assign(new Error("Offline entry must return an explicit exit status from zero through four"), { code: "INVALID_OFFLINE_EXIT", exitCode: 3 });
      process.exitCode = code;
    }).catch(reason => {
      const error = reason ?? { message: String(reason) };
      const exitCode = Number.isInteger(error.exitCode) && error.exitCode >= 1 && error.exitCode <= 4 ? error.exitCode : 3;
      console.error(JSON.stringify({ kind: "offline_error", status: error.status ?? (exitCode === 4 ? "invalid_input" : "infrastructure_failure"), code: error.code ?? "OFFLINE_FAILURE", message: String(error.message ?? error), artifacts: error.artifacts ?? null }));
      process.exitCode = exitCode;
    });
  } else {
    main(process.argv.slice(2)).catch((error) => {
      console.error(`skill-evals: ${error.message}`);
      process.exitCode = 1;
    });
  }
}

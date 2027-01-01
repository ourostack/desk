#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const defaultRepoRoot = path.resolve(__dirname, "..");
const CANONICAL_RFC = "plugins/desk/docs/agentic-engineering-v2-rfc.md";
const CANONICAL_RFC_MARKER = "<!-- canonical-agentic-engineering-v2-rfc -->";
const CURRENT_RFC = "plugins/desk/docs/agentic-engineering-v3-rfc.md";
const TOP_LEVEL_RFC_POINTERS = Object.freeze(["AGENTIC-ENGINEERING-V2.md"]);
const PUBLIC_RFC_POINTERS = Object.freeze([
  Object.freeze({
    file: "AGENTIC-ENGINEERING-V2.md",
    target: CANONICAL_RFC,
  }),
  Object.freeze({
    file: "plugins/desk/README.md",
    target: "docs/agentic-engineering-v2-rfc.md",
  }),
  // The evaluation packet goes to outside evaluators, so it is held to the RFC's public-safety denylist too.
  Object.freeze({
    file: "plugins/desk/docs/evaluation-packet.md",
    target: "agentic-engineering-v2-rfc.md",
  }),
]);
const CURRENT_RFC_POINTERS = Object.freeze([
  Object.freeze({
    file: "README.md",
    target: CURRENT_RFC,
    forbidTarget: "AGENTIC-ENGINEERING-V2.md",
  }),
  Object.freeze({
    file: "AGENTIC-ENGINEERING-V2.md",
    target: CURRENT_RFC,
  }),
  Object.freeze({
    file: "plugins/desk/README.md",
    target: "docs/agentic-engineering-v3-rfc.md",
  }),
]);
const PUBLIC_RFC_DENYLIST = new RegExp([
  "\\bMicrosoft\\b",
  "\\bPWF\\b",
  "\\bADO\\b",
  "\\bTeams\\b",
  "arimendelow",
  "platform-workflows",
  "dev\\.azure\\.com",
  "microsoft\\.com",
  ["robo", "rev"].join(""),
].join("|"), "iu");
const CURRENT_RFC_DENYLIST = new RegExp([
  "\\bMicrosoft\\b",
  "\\bPWF\\b",
  "\\bADO\\b",
  "arimendelow",
  "platform-workflows",
  "dev\\.azure\\.com",
  "microsoft\\.com",
  ["robo", "rev"].join(""),
].join("|"), "iu");
const CURRENT_RFC_CASE_SENSITIVE_DENYLIST = /\bTeams\b/u;

const DOCS = Object.freeze([
  "plugins/desk/README.md",
  "plugins/desk/docs/agent-files.md",
  "plugins/desk/mcp/README.md",
  "plugins/desk/activation/README.md",
  "plugins/desk/docs/dependency-activation-stories-and-criteria.md",
  "desk/tasks/2026-06-14-1335-planning-desk-dependency-activation.md",
]);

const PRIVACY_REQUIRED_DOCS = Object.freeze([
  "plugins/desk/README.md",
  "plugins/desk/mcp/README.md",
  "plugins/desk/activation/README.md",
]);

const TOPIC_REQUIREMENTS = Object.freeze([
  Object.freeze({
    label: "Claude native dependency activation",
    docs: Object.freeze([
      "plugins/desk/README.md",
      "plugins/desk/docs/agent-files.md",
    ]),
    terms: Object.freeze([
      "claude",
      "dependency",
      "desk + superpowers",
      "flattened",
    ]),
  }),
  Object.freeze({
    label: "Copilot root flattened bundle",
    docs: Object.freeze([
      "plugins/desk/README.md",
      "plugins/desk/docs/agent-files.md",
    ]),
    terms: Object.freeze([
      "copilot",
      "flattened superpowers metadata",
      "worker",
    ]),
  }),
  Object.freeze({
    label: "Ouroboros autonomous-agent bundle",
    docs: Object.freeze([
      "plugins/desk/README.md",
      "plugins/desk/activation/README.md",
    ]),
    terms: Object.freeze([
      "ouroboros",
      "autonomous-agent",
      "bundle",
      "$desk",
    ]),
  }),
  Object.freeze({
    label: "Generic stdio MCP-only fallback",
    docs: Object.freeze([
      "plugins/desk/mcp/README.md",
      "plugins/desk/activation/README.md",
    ]),
    terms: Object.freeze([
      "generic stdio",
      "mcp-only",
      "does not activate",
      "does not resolve plugin dependencies",
    ]),
  }),
  Object.freeze({
    label: "Desk overlay activation ladder",
    docs: Object.freeze([
      "plugins/desk/README.md",
      "plugins/desk/docs/agent-files.md",
      "plugins/desk/activation/README.md",
    ]),
    terms: Object.freeze([
      "desk:worker",
      "ms-desk",
      "area overlay",
      "selected activation",
      "active-session-visible",
    ]),
  }),
  Object.freeze({
    label: "Redaction cleanup",
    docs: Object.freeze([
      "plugins/desk/docs/dependency-activation-stories-and-criteria.md",
      "desk/tasks/2026-06-14-1335-planning-desk-dependency-activation.md",
    ]),
    terms: Object.freeze([
      "redaction",
      "tombstone",
      "artifact rotation",
    ]),
  }),
]);

const WORKFLOW_REQUIREMENTS = Object.freeze([
  Object.freeze({
    path: ".github/workflows/validate-skills.yml",
    command: "node scripts/test-desk-docs.cjs",
  }),
  Object.freeze({
    path: ".github/workflows/desk-mcp-tests.yml",
    command: "node scripts/test-desk-docs.cjs",
  }),
  // A push to main reaches that workflow through this one.
  Object.freeze({
    path: ".github/workflows/main-tests.yml",
    command: "uses: ./.github/workflows/desk-mcp-tests.yml",
    paths: [
      "plugins/desk/README.md",
      "plugins/desk/docs/**",
      "plugins/desk/mcp/README.md",
      "plugins/desk/activation/README.md",
      "desk/tasks/2026-06-14-1335-planning-desk-dependency-activation.md",
      "scripts/test-desk-docs.cjs",
    ],
  }),
]);

const MCP_TOOL_NAMES = Object.freeze([
  "desk_status",
  "desk_doctor",
  "desk_skill",
  "task_create",
  "task_update",
  "task_archive",
  "task_focus",
  "task_signoff",
  "track_create",
  "track_update",
  "friction_add",
  "friction_rollup",
  "lesson_add",
  "note",
  "improvement_open",
  "improvement_next",
  "improvement_update",
  "desk_save",
  "desk_search",
  "desk_recall",
  "desk_ready",
  "desk_context",
]);

function readRepoFile(relativePath, {
  repoRoot = defaultRepoRoot,
} = {}) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function markdownLines(relativePath, options = {}) {
  const readFile = options.readFile ?? ((file) => readRepoFile(file, options));
  const lines = readFile(relativePath).split(/\r?\n/u);
  const records = [];
  const headings = [];
  let inFence = false;

  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index];
    if (/^\s*```/u.test(text)) inFence = !inFence;
    if (!inFence) {
      const heading = text.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/u);
      if (heading) {
        const depth = heading[1].length;
        headings.length = depth - 1;
        headings.push(heading[2]);
      }
    }
    records.push({
      file: relativePath,
      line: index + 1,
      text,
      lower: text.toLowerCase(),
      headingPath: [...headings],
      inFence,
    });
  }
  return records;
}

function lineRef(record) {
  return `${record.file}:${record.line}`;
}

function headingText(record) {
  return record.headingPath.join(" > ").toLowerCase();
}

function isDeveloperOrTroubleshooting(record) {
  return /\b(troubleshoot|troubleshooting|repair|developer|development|contributor|direct development|local development)\b/u
    .test(headingText(record));
}

function isMcpOnlyFallback(record) {
  return /\b(generic stdio|mcp-only|run it directly|direct launch)\b/u.test(headingText(record));
}

function isNegatedGuidance(record) {
  return /\b(do not|don't|never|without|no |not |rather than|instead of|fails?|rejects?|avoids?|does not|must not)\b/u
    .test(record.lower);
}

function isStrictNegativeGuidance(record) {
  return /\b(do not|don't|never|must not|should not|not part of the healthy path|without manual|without requiring|without (?:me |the operator |users? )?(?:installing|running|copying|appending)|does not require|do not require|no healthy-path|no (?:normal |manual )?(?:need|requirement|manual|copy|append|mcp registration)|avoid(?:s|ing)? manual)\b/u
    .test(record.lower);
}

function isAllowedManualContext(record) {
  return isDeveloperOrTroubleshooting(record) || isMcpOnlyFallback(record) || isNegatedGuidance(record);
}

function isAllowedManualCommandContext(record) {
  return isDeveloperOrTroubleshooting(record) || isStrictNegativeGuidance(record);
}

function hasUncontrolledWorkerInstructionGuidance(record) {
  const mentionsInstructionTarget =
    /\b(?:agents\.md|worker default(?: instruction)? block|worker-default(?: instruction)? block|agent files?)\b/u
      .test(record.lower);
  const hasManualEditVerb =
    /\b(?:append|copy|copied|paste|write|drop|place|add|hand-edit|hand edit|manually edit)\b/u
      .test(record.lower);
  return mentionsInstructionTarget && hasManualEditVerb;
}

function hasManualPluginDependencyInstall(record) {
  return /\/plugin\s+install\s+(?:desk|work-suite)(?:@|\b)/u.test(record.lower) ||
    /\binstall(?:s|ed|ing)?\s+`?(?:desk|work-suite)`?\s+(?:explicitly|separately)\b/u.test(record.lower);
}

function validateHealthyPathRecord(errors, record) {
  if (
    !record.inFence &&
    /\binstall(?:s|ed|ing)?\s+desk\b/u.test(record.lower) &&
    !isAllowedManualContext(record)
  ) {
    errors.push(`${lineRef(record)} frames Desk as something to install manually in healthy-path prose`);
  }

  if (
    /\bnpm\s+install\b/u.test(record.lower) &&
    !isAllowedManualCommandContext(record)
  ) {
    errors.push(`${lineRef(record)} mentions npm install outside troubleshooting/developer notes`);
  }

  if (
    hasManualPluginDependencyInstall(record) &&
    !isAllowedManualCommandContext(record)
  ) {
    errors.push(`${lineRef(record)} presents manual Desk/Work Suite plugin dependency installation outside troubleshooting/developer notes`);
  }

  if (
    hasUncontrolledWorkerInstructionGuidance(record) &&
    !isDeveloperOrTroubleshooting(record) &&
    !isStrictNegativeGuidance(record)
  ) {
    errors.push(`${lineRef(record)} presents uncontrolled AGENTS/worker copy or append guidance`);
  }
}

function validateHealthyPathLanguage(errors, {
  docs = DOCS,
  readFile,
  repoRoot = defaultRepoRoot,
} = {}) {
  for (const doc of docs) {
    for (const record of markdownLines(doc, { readFile, repoRoot })) {
      validateHealthyPathRecord(errors, record);
    }
  }
}

function validatePrivacyNotes(errors, {
  docs = PRIVACY_REQUIRED_DOCS,
  readFile = (file) => readRepoFile(file),
} = {}) {
  for (const doc of docs) {
    const lower = readFile(doc).toLowerCase();
    const hasPrivacyNote =
      lower.includes("derivative data") &&
      lower.includes("privacy risk") &&
      lower.includes("embedding");
    if (!hasPrivacyNote) {
      errors.push(`${doc} must state that embeddings are derivative data and may carry privacy risk`);
    }
  }
}

function validateTopicCoverage(errors, {
  requirements = TOPIC_REQUIREMENTS,
  readFile,
  repoRoot = defaultRepoRoot,
} = {}) {
  const loadFile = readFile ?? ((file) => readRepoFile(file, { repoRoot }));
  for (const requirement of requirements) {
    const body = requirement.docs.map((doc) => loadFile(doc).toLowerCase()).join("\n");
    const missing = requirement.terms.filter((term) => !body.includes(term.toLowerCase()));
    if (missing.length > 0) {
      errors.push(`docs must cover ${requirement.label}: missing ${missing.join(", ")} in ${requirement.docs.join(", ")}`);
    }
  }
}

function normalizeRepoPath(filePath) {
  return filePath.replace(/\\/gu, "/");
}

function listTrackedMarkdownFiles({
  repoRoot = defaultRepoRoot,
} = {}) {
  const output = execFileSync("git", ["ls-files"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return output
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .filter((entry) => entry.endsWith(".md"))
    .map(normalizeRepoPath);
}

function findCanonicalRfcCopies({
  repoRoot = defaultRepoRoot,
  readFile = (file) => readRepoFile(file, { repoRoot }),
  markdownFiles = listTrackedMarkdownFiles({ repoRoot }),
} = {}) {
  return markdownFiles.filter((file) => {
    if (/(^|\/)(?:_?archive)(?:\/|$)/iu.test(file)) return false;
    const body = readFile(file);
    return body.includes(CANONICAL_RFC_MARKER) || declaresCanonicalRfc(body);
  });
}

function declaresCanonicalRfc(body) {
  return body
    .split(/[.!?\n]+/u)
    .some((sentence) => {
      const [head, ...contrasts] = sentence.split(/\bbut\b/iu);
      const subject = head.match(/\bthis(?:\s+(?:document|file|rfc))?\b/iu);
      if (!subject) return false;
      const predicates = [
        head.slice(subject.index + subject[0].length),
        ...contrasts,
      ];
      return predicates.some(isCanonicalAssertionClause);
    });
}

function isCanonicalAssertionClause(clause) {
  if (!/^\s+(?:is|serves as|constitutes|defines|establishes|acts as|becomes|remains)\b/iu.test(clause)) {
    return false;
  }
  if (!/\bcanonical\b/iu.test(clause) || !/\brfc\b/iu.test(clause)) return false;
  if (/\b(?:not|never|does not|is not|isn't|doesn't|cannot|can't|no longer|neither|nor)\b/iu.test(clause)) {
    return false;
  }
  if (/\b(?:is|serves as|constitutes|defines|establishes|acts as|becomes|remains)\s+(?:(?:merely|only|just)\s+)?(?:an?\s+|the\s+)?(?:active\s+)?(?:canonical\s+rfc\s+)?(?:pointer|redirect|link|reference)\s+to\s+[^.!?]*\bcanonical\b[^.!?]*\brfc\b/iu.test(clause)) {
    return false;
  }
  return !/\bcanonical\b[^.!?]*\brfc\b\s+(?:pointer|redirect|link|reference)\b/iu.test(clause);
}

function markdownLinkDestinations(body) {
  const renderedBody = body
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/^\s{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1\s*$/gmu, "")
    .replace(/(`+)[^`\n]*\1/gu, "")
    .replace(/!\[[^\]]*\]\([^)\n]*\)/gu, "")
    .replace(/!\[[^\]]*\]\[[^\]]*\]/gu, "");
  const definitions = new Map();
  for (const match of renderedBody.matchAll(
    /^\s{0,3}\[([^\]]+)\]:\s*(?:<([^>\n]+)>|([^\s]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*$/gmu,
  )) {
    definitions.set(normalizeReferenceLabel(match[1]), match[2] ?? match[3]);
  }

  const destinations = [];
  for (const match of renderedBody.matchAll(
    /(?<!!)\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/gu,
  )) {
    destinations.push(match[1] ?? match[2]);
  }
  for (const match of renderedBody.matchAll(/(?<!!)\[([^\]]*)\]\[([^\]]*)\]/gu)) {
    const label = normalizeReferenceLabel(match[2] || match[1]);
    const destination = definitions.get(label);
    if (destination) destinations.push(destination);
  }
  return destinations;
}

function normalizeReferenceLabel(label) {
  return label.trim().replace(/\s+/gu, " ").toLowerCase();
}

function localMarkdownLinkPaths({
  file,
  body,
  repoRoot = defaultRepoRoot,
} = {}) {
  return markdownLinkDestinations(body)
    .filter((target) => target && !/^(?:https?:|mailto:|#)/iu.test(target))
    .map((target) => target.split("#")[0].split("?")[0])
    .filter(Boolean)
    .map((target) => path.resolve(
      repoRoot,
      path.dirname(file),
      decodeURIComponent(target),
    ));
}

function validateLocalMarkdownLinks(errors, {
  file,
  body,
  repoRoot = defaultRepoRoot,
  exists = fs.existsSync,
} = {}) {
  const resolvedLinks = localMarkdownLinkPaths({ file, body, repoRoot });
  for (const resolved of resolvedLinks) {
    if (!exists(resolved)) {
      errors.push(`${file} has broken local link ${path.relative(path.join(repoRoot, path.dirname(file)), resolved)}`);
    }
  }
}

function validateCanonicalRfc(errors, {
  readFile = (file) => readRepoFile(file),
  repoRoot = defaultRepoRoot,
  canonicalRfc = CANONICAL_RFC,
  denylist = PUBLIC_RFC_DENYLIST,
  markdownFiles = listTrackedMarkdownFiles({ repoRoot }),
  exists = fs.existsSync,
} = {}) {
  assert.equal(exists(path.join(repoRoot, canonicalRfc)), true);
  const rfc = readFile(canonicalRfc);
  assert.match(rfc, /^# Agentic Engineering Epoch 2\s*$/mu);
  assert.equal(
    rfc.split(CANONICAL_RFC_MARKER).length - 1,
    1,
    "canonical RFC must contain exactly one canonical marker",
  );
  assert.doesNotMatch(rfc, denylist);
  const linkErrors = [];
  validateLocalMarkdownLinks(linkErrors, { file: canonicalRfc, body: rfc, repoRoot, exists });
  assert.deepStrictEqual(linkErrors, [], linkErrors.join("; "));
  assert.deepStrictEqual(
    findCanonicalRfcCopies({ repoRoot, readFile, markdownFiles }),
    [canonicalRfc],
    "exactly one active canonical Agentic Engineering Epoch 2 RFC must exist",
  );
}

function validateCanonicalRfcPointers(errors, {
  pointers = PUBLIC_RFC_POINTERS,
  denylist = PUBLIC_RFC_DENYLIST,
  readFile = (file) => readRepoFile(file),
  repoRoot = defaultRepoRoot,
  exists = fs.existsSync,
} = {}) {
  for (const pointer of pointers) {
    const { file, target } = typeof pointer === "string"
      ? { file: pointer, target: CANONICAL_RFC }
      : pointer;
    const body = readFile(file);
    const expectedTarget = path.resolve(repoRoot, path.dirname(file), target);
    const linkedTargets = localMarkdownLinkPaths({ file, body, repoRoot });
    if (!linkedTargets.includes(expectedTarget)) {
      errors.push(`${file} must link to ${target}`);
      continue;
    }
    if (denylist.test(body)) {
      errors.push(`${file} violates the public-safety denylist`);
    }
    validateLocalMarkdownLinks(errors, { file, body, repoRoot, exists });
  }
}

function validateCurrentRfc(errors, {
  readFile = (file) => readRepoFile(file),
  repoRoot = defaultRepoRoot,
  currentRfc = CURRENT_RFC,
  exists = fs.existsSync,
} = {}) {
  assert.equal(exists(path.join(repoRoot, currentRfc)), true);
  const rfc = readFile(currentRfc);
  assert.match(rfc, /^# Agentic Engineering Epoch 3\s*$/mu);
  assert.doesNotMatch(rfc, CURRENT_RFC_DENYLIST);
  assert.doesNotMatch(rfc, CURRENT_RFC_CASE_SENSITIVE_DENYLIST);
  const linkErrors = [];
  validateLocalMarkdownLinks(linkErrors, { file: currentRfc, body: rfc, repoRoot, exists });
  assert.deepStrictEqual(linkErrors, [], linkErrors.join("; "));
}

function validateCurrentRfcPointers(errors, {
  pointers = CURRENT_RFC_POINTERS,
  readFile = (file) => readRepoFile(file),
  repoRoot = defaultRepoRoot,
  exists = fs.existsSync,
} = {}) {
  for (const pointer of pointers) {
    const body = readFile(pointer.file);
    const linkedTargets = localMarkdownLinkPaths({ file: pointer.file, body, repoRoot });
    const expectedTarget = path.resolve(repoRoot, path.dirname(pointer.file), pointer.target);
    if (!linkedTargets.includes(expectedTarget)) {
      errors.push(`${pointer.file} must link to ${pointer.target}`);
      continue;
    }
    if (pointer.forbidTarget) {
      const forbiddenTarget = path.resolve(repoRoot, path.dirname(pointer.file), pointer.forbidTarget);
      if (linkedTargets.includes(forbiddenTarget)) {
        errors.push(`${pointer.file} must not link to ${pointer.forbidTarget}`);
      }
    }
    validateLocalMarkdownLinks(errors, { file: pointer.file, body, repoRoot, exists });
  }
}

// ouroboros.bot prints these two statuses from this README every hour (ourostack/ouroboros-website,
// scripts/refresh-status.mjs, whose patterns these repeat). Words it can't read leave the site on the old status.
const SITE_STATUSES = Object.freeze([
  Object.freeze({
    of: "Codex",
    states: Object.freeze(["alpha", "beta", "experimental", "under construction", "out"]),
    words: "with Codex <state> via stdio MCP",
    read: (readme) => readme.match(/\bwith Codex ([a-z ]+) via stdio MCP\b/u)?.[1],
  }),
  Object.freeze({
    of: "Hosted Desk",
    // The site reads one word here, so not "under construction".
    states: Object.freeze(["alpha", "beta", "experimental", "out"]),
    words: "The hosted connector for Claude is in <state>\" on the \"**Status:**\" line, or \"is out",
    read: (readme) => readme.match(/^\*\*Status:\*\* (.+)$/mu)?.[1]
      .match(/The hosted connector for Claude(?: \(\[[^\]\n]+\]\([^\n)]+\)\))? is (?:in )?([a-z]+)\b/u)?.[1],
  }),
]);

function validateSiteStatuses(errors, { readFile = (file) => readRepoFile(file) } = {}) {
  const readme = readFile("README.md");
  for (const { of, states, words, read } of SITE_STATUSES) {
    if (states.includes(read(readme))) continue;
    errors.push(`README.md: ouroboros.bot reads how ready ${of} is from the words "${words}", and can't find them. Put them back with one of these states: ${states.join(", ")}. To word it another way, first change scripts/refresh-status.mjs in ourostack/ouroboros-website to read the new words, then the pattern here.`);
  }
}

function validateWorkflowWiring(errors, {
  requirements = WORKFLOW_REQUIREMENTS,
  readFile = (file) => readRepoFile(file),
} = {}) {
  for (const requirement of requirements) {
    const body = readFile(requirement.path);
    if (!body.includes(requirement.command)) {
      errors.push(`${requirement.path} must run ${requirement.command}`);
    }
    // A workflow whose push is filtered only by paths-ignore runs on every path it does not ignore. Only the push block is read.
    const lines = body.split("\n");
    const pushStart = lines.indexOf("  push:");
    const pushEnd = pushStart === -1 ? -1 : lines.findIndex((line, index) => index > pushStart && /^ {0,2}\S/u.test(line));
    const push = pushStart === -1 ? "" : lines.slice(pushStart + 1, pushEnd === -1 ? lines.length : pushEnd).join("\n");
    const ignoreBlock = /^ {4}paths-ignore:\s*\n((?: {6}-[ \t]+.*(?:\n|$))+)/mu.exec(push);
    if (ignoreBlock && !/^ {4}paths:\s*$/mu.test(push)) {
      const ignored = [...ignoreBlock[1].matchAll(/-\s+["']?([^"'\n]+?)["']?\s*$/gmu)].map((match) => match[1]);
      // An exact name or a plain `dir/**` is compared; any other wildcard counts as ignoring the path, to stay on the safe side.
      const ignores = (entry, target) => entry === target
        || (entry.endsWith("/**") && !/[*?[\]!]/u.test(entry.slice(0, -3)) ? target.startsWith(entry.slice(0, -2)) : /[*?[\]!]/u.test(entry));
      for (const requiredPath of requirement.paths ?? []) {
        if (ignored.some((entry) => ignores(entry, requiredPath))) {
          errors.push(`${requirement.path} path filters must not ignore ${requiredPath}`);
        }
      }
      continue;
    }
    for (const requiredPath of requirement.paths ?? []) {
      const pathPattern = new RegExp(`^\\s*-\\s+["']?${escapeRegExp(requiredPath)}["']?\\s*$`, "mu");
      if (!pathPattern.test(body)) {
        errors.push(`${requirement.path} path filters must include ${requiredPath}`);
      }
    }
  }
}

function validateMcpReadmeToolSurface(errors, {
  readFile = (file) => readRepoFile(file),
  tools = MCP_TOOL_NAMES,
} = {}) {
  const body = readFile("plugins/desk/mcp/README.md");
  const expectedCount = tools.length;
  if (!body.includes(`## Tools exposed (${expectedCount})`)) {
    errors.push(`plugins/desk/mcp/README.md must advertise ${expectedCount} exposed tools`);
  }
  if (!body.includes(`All ${expectedCount} tools are wired to real implementations.`)) {
    errors.push(`plugins/desk/mcp/README.md must state all ${expectedCount} tools are wired`);
  }
  for (const tool of tools) {
    if (!body.includes(`\`${tool}\``)) {
      errors.push(`plugins/desk/mcp/README.md must list ${tool}`);
    }
  }
  if (/\b(?:12|13)\s+tools?\b/u.test(body)) {
    errors.push("plugins/desk/mcp/README.md must not contain stale 12/13 tool counts");
  }
  // A count and a "mentioned somewhere" check both pass while the enumerated
  // list quietly drifts, so compare the names the list actually enumerates.
  const enumerated = enumeratedReadmeTools(body);
  const missing = tools.filter((tool) => !enumerated.includes(tool));
  if (missing.length) {
    errors.push(`plugins/desk/mcp/README.md must enumerate ${missing.join(", ")} in its tool list`);
  }
  const unexpected = enumerated.filter((name) => !tools.includes(name));
  if (unexpected.length) {
    errors.push(`plugins/desk/mcp/README.md enumerates ${unexpected.join(", ")}, which is not an exposed tool`);
  }
}

function readmeToolSection(body) {
  const start = body.indexOf("## Tools exposed");
  if (start === -1) return "";
  const section = body.slice(start);
  const next = section.indexOf("\n## ");
  return next === -1 ? section : section.slice(0, next);
}

// Only the list itself counts. A tool named in the prose around the list is
// not discoverable as part of the surface, so counting prose would let a
// removed bullet pass.
function enumeratedReadmeTools(body) {
  const names = new Set();
  for (const line of readmeToolSection(body).split(/\r?\n/u)) {
    if (!/^\s*-\s/u.test(line)) continue;
    for (const match of line.matchAll(/`([a-z][a-z_]*)`/gu)) names.add(match[1]);
  }
  return [...names];
}

function deskMcpRegistryToolNames(readFile) {
  const source = readFile("plugins/desk/mcp/src/tool-names.js");
  const match = source.match(/export\s+const\s+TOOL_NAMES\s*=\s*\[([\s\S]*?)\]/u);
  if (!match) return [];
  return [...match[1].matchAll(/"([^"]+)"/gu)].map((entry) => entry[1]);
}

// The documented surface is a copy of the registry, and a copy drifts. Compare
// them directly so a tool that is added or retired in `tool-names.js` cannot
// stay undocumented — or stay documented after it is gone.
function validateMcpToolRegistrySurface(errors, {
  readFile = (file) => readRepoFile(file),
  tools = MCP_TOOL_NAMES,
} = {}) {
  const registry = deskMcpRegistryToolNames(readFile);
  if (!registry.length) {
    errors.push("plugins/desk/mcp/src/tool-names.js must export a readable TOOL_NAMES registry");
    return;
  }
  const undocumented = registry.filter((name) => !tools.includes(name));
  if (undocumented.length) {
    errors.push(`the documented MCP tool surface is missing registered tool(s) ${undocumented.join(", ")}`);
  }
  const retired = tools.filter((name) => !registry.includes(name));
  if (retired.length) {
    errors.push(`the documented MCP tool surface names unregistered tool(s) ${retired.join(", ")}`);
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function fixtureRecord(text, headingPath = [], options = {}) {
  return {
    file: options.file ?? "fixture.md",
    line: options.line ?? 1,
    text,
    lower: text.toLowerCase(),
    headingPath,
    inFence: options.inFence ?? false,
  };
}

function fixtureErrors(text, headingPath = []) {
  const errors = [];
  validateHealthyPathRecord(errors, fixtureRecord(text, headingPath));
  return errors;
}

function assertFixtureFails(errors, text, expected) {
  const found = fixtureErrors(text);
  if (!found.some((error) => error.includes(expected))) {
    errors.push(`docs validator self-test failed: expected ${JSON.stringify(text)} to fail with ${expected}`);
  }
}

function assertFixturePasses(errors, text, headingPath) {
  const found = fixtureErrors(text, headingPath);
  if (found.length > 0) {
    errors.push(`docs validator self-test failed: expected ${JSON.stringify(text)} to pass, got ${found.join("; ")}`);
  }
}

const DEFAULT_FAILING_FIXTURES = Object.freeze([
  Object.freeze({
    text: "Run `npm install` instead of using the runtime pack.",
    expected: "npm install",
  }),
  Object.freeze({
    text: "Append the worker-default instruction block to AGENTS.md.",
    expected: "AGENTS/worker copy or append",
  }),
  Object.freeze({
    text: "/plugin install desk@ourostack",
    expected: "manual Desk/Work Suite plugin dependency installation",
  }),
  Object.freeze({
    text: "Claude Code requires you to install `work-suite` explicitly.",
    expected: "manual Desk/Work Suite plugin dependency installation",
  }),
]);

const DEFAULT_PASSING_FIXTURES = Object.freeze([
  Object.freeze({
    text: "Direct development checkouts can still run `npm install` when intentionally working on the MCP package.",
    headingPath: ["Developer notes"],
  }),
  Object.freeze({
    text: "/plugin install desk@ourostack",
    headingPath: ["Troubleshooting"],
  }),
  Object.freeze({ text: "Copied agent files are not part of the healthy path." }),
]);

function validateValidatorFixtures(errors, {
  failingFixtures = DEFAULT_FAILING_FIXTURES,
  passingFixtures = DEFAULT_PASSING_FIXTURES,
} = {}) {
  for (const fixture of failingFixtures) {
    assertFixtureFails(errors, fixture.text, fixture.expected);
  }
  for (const fixture of passingFixtures) {
    assertFixturePasses(errors, fixture.text, fixture.headingPath ?? []);
  }
}

function validateAll({
  docs = DOCS,
  privacyRequiredDocs = PRIVACY_REQUIRED_DOCS,
  topicRequirements = TOPIC_REQUIREMENTS,
  workflowRequirements = WORKFLOW_REQUIREMENTS,
  readFile,
  repoRoot = defaultRepoRoot,
} = {}) {
  const errors = [];
  validateValidatorFixtures(errors);
  try {
    validateCanonicalRfc(errors, { readFile, repoRoot });
  } catch (error) {
    errors.push(`canonical RFC validation failed: ${error.message}`);
  }
  validateCanonicalRfcPointers(errors, { readFile, repoRoot });
  try {
    validateCurrentRfc(errors, { readFile, repoRoot });
  } catch (error) {
    errors.push(`current RFC validation failed: ${error.message}`);
  }
  validateCurrentRfcPointers(errors, { readFile, repoRoot });
  validateSiteStatuses(errors, { readFile });
  validateWorkflowWiring(errors, { requirements: workflowRequirements, readFile });
  validateHealthyPathLanguage(errors, { docs, readFile, repoRoot });
  validateMcpReadmeToolSurface(errors, { readFile });
  validateMcpToolRegistrySurface(errors, { readFile });
  validatePrivacyNotes(errors, { docs: privacyRequiredDocs, readFile });
  validateTopicCoverage(errors, { requirements: topicRequirements, readFile, repoRoot });
  return errors;
}

function run({
  stderr = process.stderr,
  stdout = process.stdout,
  ...options
} = {}) {
  const errors = validateAll(options);

  if (errors.length > 0) {
    stderr.write("Desk docs validation failed:\n");
    for (const error of errors) stderr.write(`- ${error}\n`);
    return 1;
  }
  stdout.write("Desk docs validation passed.\n");
  return 0;
}

function startCli({
  isMain = require.main === module,
  setExitCode = (code) => {
    process.exitCode = code;
  },
  runFn = run,
} = {}) {
  if (!isMain) return null;
  const code = runFn();
  setExitCode(code);
  return code;
}

module.exports = {
  CANONICAL_RFC,
  CANONICAL_RFC_MARKER,
  CURRENT_RFC,
  CURRENT_RFC_POINTERS,
  DOCS,
  MCP_TOOL_NAMES,
  PRIVACY_REQUIRED_DOCS,
  PUBLIC_RFC_POINTERS,
  TOP_LEVEL_RFC_POINTERS,
  TOPIC_REQUIREMENTS,
  WORKFLOW_REQUIREMENTS,
  findCanonicalRfcCopies,
  fixtureRecord,
  fixtureErrors,
  markdownLines,
  listTrackedMarkdownFiles,
  localMarkdownLinkPaths,
  run,
  startCli,
  validateAll,
  validateCanonicalRfc,
  validateCanonicalRfcPointers,
  validateCurrentRfc,
  validateCurrentRfcPointers,
  validateHealthyPathLanguage,
  validateHealthyPathRecord,
  validateMcpReadmeToolSurface,
  validateMcpToolRegistrySurface,
  validatePrivacyNotes,
  validateSiteStatuses,
  validateTopicCoverage,
  validateValidatorFixtures,
  validateWorkflowWiring,
  validateLocalMarkdownLinks,
};

startCli();

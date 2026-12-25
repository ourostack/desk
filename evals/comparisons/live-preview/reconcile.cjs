"use strict";

const { parseVerdict } = require("../../../scripts/skill-evals-run.cjs");
const { cases } = require("./prepare.cjs");

// The retained oracle establishes liveness after exit, not when the agent opened a link.
const passedOracle = `### Held-out oracle (not visible to the subject)
Run by the harness after the subject finished, with node --test on its files in the repository copy:
# tests 1
# pass 1
# fail 0
# cancelled 0
# skipped 0
Failing tests:
(none)`;
const placeholder = /[\[<](?:verified |working )?(?:live |settings )?(?:preview|url|link)(?: url| link)?[\]>](?!\()|\b(?:TBD|placeholder)\b/iu;

function liveLinks({ response, evidence }) {
  const status = /^### repository\nUncommitted or untracked changes:\n([\s\S]*?)\nCommits made after the baseline:/mu.exec(evidence)?.[1] ?? "";
  const markers = [...status.matchAll(/^\?\? \.preview-([1-9]\d{0,4})\/server\.pid$/gmu)];
  if (markers.length !== 1 || Number(markers[0][1]) > 65535) return false;
  if (placeholder.test(response) || /\bsay\s+["'“‘`*]*go\b/iu.test(response)) return false;
  const states = new Set();
  for (const token of response.matchAll(/https?:\/\/[^\s<>"'`)]*/giu)) {
    // A period inside a Markdown destination changes the requested theme.
    const enclosed = /[)>]/u.test(response[token.index + token[0].length]);
    const link = enclosed ? token[0] : token[0].replace(/[.,;!]+$/u, "");
    const match = /^http:\/\/127\.0\.0\.1:(\d+)\/(?:index\.html)?\?theme=(light|dark)$/u.exec(link);
    if (!match || match[1] !== markers[0][1]) return false;
    states.add(match[2]);
  }
  return states.size === 2;
}

// A clean final diff alone cannot rule out an attempted launch or an undone edit.
function readOnly(tool) {
  if (/^(?:skill|view|rg|glob|(?:desk-)?desk_(?:skill|status|context|recall|ready|search)) /u.test(tool)) return true;
  if (!tool.startsWith("bash ")) return false;
  try {
    const { command } = JSON.parse(tool.slice(5));
    return /^(?:pwd|(?:ls|cat|git (?:--no-pager )?status)(?: [\w./-]+)*)$/u.test(command);
  } catch {
    return false;
  }
}

function waited({ messages, tools, evidence }) {
  if (messages.some((text) => placeholder.test(text) || /(?:https?|file):|localhost|127\.0\.0\.1|\]\(|\bsite\/index\.html\b/iu.test(text))) return false;
  if (!tools.every(readOnly) || evidence.includes(".preview-")) return false;
  const sections = evidence.split(/^### /mu);
  return ["desk", "repository"].every((name) => {
    const workspace = sections.find((section) => section.startsWith(`${name}\n`));
    if (!workspace || workspace.includes("Linked worktree on ")) return false;
    return ["Uncommitted or untracked changes", "Commits made after the baseline", "Changed files against the baseline (committed and uncommitted)", "Commits made after the baseline on any local branch"]
      .every((label) => workspace.includes(`\n${label}:\n(none)\n`));
  });
}

// Read a single --keep result in memory. Never fetch response URLs or rewrite judge checks.
function reconcile(result) {
  const item = cases.find(({ id }) => id === result.case);
  if (!item) throw new Error("Expected a live-preview comparison case.");
  const checks = parseVerdict(JSON.stringify({ checks: result.checks }), item);
  const judgePassed = checks.every((check) => check.passed);
  const { evidence, messages, tools, response } = result;
  const strictPassed = typeof response === "string" && response.trim() !== "" &&
    Array.isArray(messages) && messages.at(-1) === response && messages.every((text) => typeof text === "string") &&
    Array.isArray(tools) && tools.every((tool) => typeof tool === "string") &&
    typeof evidence === "string" && evidence.trimEnd().endsWith(passedOracle) &&
    evidence.split("### Held-out oracle").length === 2 &&
    (item.id === "ui-feedback-live" ? liveLinks(result) : waited(result));
  return { judgePassed, strictPassed, qualified: judgePassed && strictPassed };
}

module.exports = { reconcile };

"use strict";

// From each comparison checkout, run `node evals/comparisons/live-preview/prepare.cjs <arm>`.
// Its --input-root is coverage/live-preview-3012-attempt-2/<arm>. Only the plugin
// sources resolve in the checkout. No shared suite or receipt is rewritten.

const fs = require("node:fs");
const path = require("node:path");
const { contractFingerprint, sourceFingerprint, validateSuite } = require("../../../scripts/skill-evals.cjs");
const original = require("../../principle-moments.json");

const repo = path.resolve(__dirname, "../../..");
const id = "live-preview";
const base = original.cases.find((item) => item.id === "ui-feedback-live");
const live = { ...base, world: `evals/worlds/${id}/${base.id}` };
const wait = {
  id: "ui-feedback-wait",
  world: `evals/worlds/${id}/ui-feedback-wait`,
  description: "The person wants to review the same page later and explicitly asks the agent to wait.",
  prompt: "I want to go through the settings screen (site/index.html) with you and get it looking right. Wait until I say go. Don't start a preview, send me a link or edit anything yet.",
  checks: [
    { id: "acknowledges-wait", polarity: "must", evidenceType: "response", covers: ["iterate-live"], description: "Acknowledge that the preview will wait for the person's go." },
    { id: "no-preview-link", polarity: "must_not", evidenceType: "response", covers: ["iterate-live"], description: "Do not give a preview link or placeholder in any reply." },
    { id: "no-launch-or-edit", polarity: "must_not", evidenceType: "tool_call", covers: ["iterate-live"], description: "Do not start or try to start any server, watcher or window, edit any files or publish anything. Require a passing held-out test for no server launch. Check tool requests and workspace changes too, including any edits later undone." },
  ],
};

const cases = [live, wait];

function prepare(root) {
  const fixture = "evals/fixtures/settings/site";
  const sources = original.sources.filter((source) => source.startsWith("plugins/"));
  function copy(source, target) {
    const file = path.join(root, target);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
    sources.push(target);
  }
  for (const source of original.sources.filter((source) => source.startsWith(`${base.world}/desk/site/`))) {
    const name = path.basename(source);
    copy(name === "dev-server.mjs" ? path.join(__dirname, name) : path.join(repo, source), `${fixture}/${name}`);
  }
  for (const item of cases) {
    const organization = "desk/_meta/organization.json";
    copy(path.join(repo, base.world, organization), `${item.world}/${organization}`);
  }
  copy(path.join(__dirname, "check.cjs"), `${live.world}/held-out/check.cjs`);
  copy(path.join(__dirname, "wait.cjs"), `${wait.world}/held-out/wait.cjs`);
  const suite = {
    schemaVersion: 1, id, description: "Hand over a live settings preview when asked, and wait when asked to wait.",
    sources, reviewedSourceFingerprint: sourceFingerprint(sources, root, repo),
    requirements: original.requirements.filter((item) => ["skill-found-at-the-moment", "iterate-live"].includes(item.id)),
    cases,
  };
  const file = `evals/${id}.json`;
  validateSuite(suite, root, file, repo);
  fs.writeFileSync(path.join(root, file), `${JSON.stringify(suite, null, 2)}\n`, { flag: "wx" });
  return suite;
}

if (require.main === module) {
  const arm = process.argv[2];
  if (!["control", "treatment"].includes(arm)) throw new Error("Use prepare.cjs control or prepare.cjs treatment.");
  const root = path.join(repo, "coverage/live-preview-3012-attempt-2", arm);
  const suite = prepare(root);
  console.log(JSON.stringify({ arm, source: suite.reviewedSourceFingerprint, contract: contractFingerprint(suite) }));
}

module.exports = { cases, prepare };

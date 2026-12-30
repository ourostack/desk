#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { test } = require("node:test");
const fs = require("node:fs");

const checker = path.resolve(__dirname, "../plugins/desk/skills/pr-surface-hygiene/check-visual-proof.cjs");
const image = "![Parser fixture, not product proof](https://github.com/user-attachments/assets/00000000-0000-4000-8000-000000000543)";
const reason = "No visual change: Only the retry backoff calculation changes; no output or interface changes.";
const pending = "Visual proof pending: This PR's CI is the only approved way to show the named test annotations. Embed a capture from that run before review.";

function run(body, visualChange = "unknown", args = []) {
  return spawnSync(process.execPath, [checker, "--stdin", "--visual-change", visualChange, ...args], {
    input: body,
    encoding: "utf8",
  });
}

function runEvent(event, args = []) {
  const file = path.resolve(__dirname, `../coverage/pr-visual-proof-${process.pid}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(event), { flag: "wx" });
  try {
    return spawnSync(process.execPath, [checker, "--event", file, ...args], { encoding: "utf8" });
  } finally {
    fs.unlinkSync(file);
  }
}

test("GivenMissingProof_WhenPreparing_RefusesPublication", () => {
  assert.equal(fs.existsSync(checker), true, "PR preparation needs an executable visual-proof gate");
  const result = run("## What\nAdjust the results page.");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /inline image|No visual change/u);
});

for (const [name, body] of [
  ["markdown image", image],
  ["HTML image", '<img alt="Safe fixture" width="640" src="https://images.test/capture.png">'],
  ["reference image", "![Safe fixture][proof]\n\n[proof]: https://images.test/capture.png"],
  ["linked image", `[${image}](https://images.test/full.png)`],
]) {
  test(`Given${name}_WhenVisibleChange_AcceptsInlineProof`, () => {
    const result = run(body, "yes");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /inline image/iu);
  });
}

for (const [name, body] of [
  ["empty", ""],
  ["link only", "[Screenshot](https://images.test/capture.png)"],
  ["commented image", `<!-- ${image} -->`],
  ["fenced image", `\`\`\`md\n${image}\n\`\`\``],
  ["tilde fence", `~~~md\n${image}\n~~~`],
  ["indented code", `    ${image}`],
  ["inline code", `\`${image}\``],
  ["escaped image", `\\${image}`],
  ["relative image", "![Safe fixture](./capture.png)"],
  ["placeholder URL", "![Capture](https://example.com/screenshot.png)"],
  ["github blob image", "![Capture](https://github.com/acme/private/blob/main/capture.png?raw=true)"],
  ["github raw host image", "![Capture](https://raw.githubusercontent.com/acme/private/main/capture.png)"],
  ["tokenised user-content image", "![Capture](https://private-user-images.githubusercontent.com/1/2.png?token=abc)"],
  ["temporary signed renderer image", "![Capture](https://private-user-images.githubusercontent.com/1/2.png?jwt=abc)"],
  ["empty source", '<img alt="Capture" src="">'],
  ["lazy source only", '<img data-src="https://images.test/capture.png">'],
  ["source inside alt", '<img alt="example src=\'https://images.test/capture.png\'">'],
  ["escaped HTML", '\\<img src="https://images.test/capture.png">'],
  ["data URL", '<img src="data:image/png;base64,AAAA">'],
  ["missing reference", "![Safe fixture][missing]"],
  ["blank reason", "No visual change:"],
  ["placeholder reason", "No visual change: <reason>"],
  ["template reason", "No visual change: TODO describe why"],
  ["commented reason", `<!-- ${reason} -->`],
  ["fenced reason", `\`\`\`\n${reason}\n\`\`\``],
]) {
  test(`Given${name}_WhenChecking_RejectsMissingProof`, () => {
    const result = run(body);
    assert.equal(result.status, 1, result.stdout);
  });
}

test("GivenSpecificReason_WhenNonvisual_AcceptsExplanation", () => {
  const result = run(reason, "no");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /reason.*review/iu);
});

test("GivenSpecificReason_WhenVisibleChange_RejectsBypass", () => {
  const result = run(reason, "yes");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /visible|visual change/iu);
});

test("GivenPrivacyReason_WhenVisibleChange_RejectsWithheldProof", () => {
  const result = run("No visual change: Screenshots withheld because they contain private messages.", "yes");
  assert.equal(result.status, 1, result.stdout);
});

test("GivenBodyEdited_WhenRechecked_DoesNotReuseEarlierSuccess", () => {
  assert.equal(run(image).status, 0);
  assert.equal(run("Removed proof").status, 1);
});

test("Only a declared PR-CI-only draft can open pending a named capture", () => {
  const result = run(`${pending}\r\n\r\n## Why\r\nPinpoint failing tests.`, "pr-ci-only", ["--draft"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /draft only.*before review/iu);
  for (const classification of ["yes", "no", "unknown"]) {
    assert.equal(run(pending, classification, ["--draft"]).status, 1, classification);
  }
  for (const body of [
    "Visual proof pending: Waiting for CI.",
    pending.split(". ")[0] + ".",
    pending.replace("the named test annotations", "<what to capture>"),
    pending.replace("the named test annotations", "TODO name the result"),
    pending.replace("the named test annotations", "the result"),
    pending.replace("the named test annotations", "- -"),
    `<!-- ${pending} -->`, `\`\`\`\n${pending}\n\`\`\``, `    ${pending}`, `\`${pending}\``,
    `<details>\n${pending}\n</details>`, `<pre>\n${pending}\n</pre>`,
    `${pending}\n${pending}`, `${pending}\n${reason}`, reason, "",
  ]) {
    assert.equal(run(body, "pr-ci-only", ["--draft"]).status, 1, body);
  }
});

test("Readiness needs the image in place of the pending note, even while the PR is still a draft", () => {
  for (const classification of ["pr-ci-only", "yes", "unknown"]) {
    for (const body of [pending, `${pending}\n${image}`, `${image}\n${pending}`, `  ${pending}\n${image}`, "Removed pending note"]) {
      assert.equal(run(body, classification).status, 1, `${classification}: ${body}`);
    }
    assert.equal(run(image, classification).status, 0);
  }
  assert.equal(run(reason, "pr-ci-only").status, 1);
});

test("Markdown formatting cannot hide a pending note next to an image", () => {
  for (const note of [
    `- ${pending}`, `> ${pending}`, `1. ${pending}`, `- [ ] ${pending}`,
    pending.replace("Visual proof pending:", "**Visual proof pending:**"),
    pending.replace("Visual proof pending", "__Visual proof pending__"),
  ]) {
    assert.equal(run(`${image}\n\n${note}`, "yes").status, 1, note);
    assert.equal(run(note, "pr-ci-only", ["--draft"]).status, 1, note);
  }
  const examples = `<!-- ${pending} -->\n\`${pending}\`\n\n    ${pending}\n\n~~~md\n- ${pending}\n~~~`;
  assert.equal(run(`${examples}\n\n${image}`, "yes").status, 0);
});

test("A rendered nonvisual claim contradicts both a draft note and visible proof", () => {
  for (const claim of [` ${reason}`, `  ${reason}`, `   ${reason}`, `- **${reason}**`]) {
    assert.equal(run(`${pending}\n\n${claim}`, "pr-ci-only", ["--draft"]).status, 1, claim);
    assert.equal(run(`${image}\n\n${claim}`, "yes").status, 1, claim);
  }
  assert.equal(run(`${pending}\n\n    ${reason}`, "pr-ci-only", ["--draft"]).status, 0);
});

test("A saved pending note needs both a trusted classification and a draft event, never a ready transition", () => {
  const args = ["--visual-change", "pr-ci-only"];
  const opened = { action: "opened", pull_request: { draft: true, body: pending } };
  assert.equal(runEvent(opened, args).status, 0);
  assert.equal(runEvent(opened).status, 1);
  assert.equal(runEvent(opened, ["--visual-change", "yes"]).status, 1);
  for (const draft of [false, undefined, null, "true", 1]) {
    assert.equal(runEvent({ action: "edited", pull_request: { draft, body: pending } }, args).status, 1, String(draft));
  }
  const ready = { ...opened, action: "ready_for_review" };
  assert.equal(runEvent(ready, args).status, 1);
  assert.equal(runEvent({ ...opened, action: undefined }, args).status, 1);
  assert.equal(runEvent({ ...opened, action: "review_requested" }, args).status, 1);
  assert.equal(runEvent({ ...ready, pull_request: { draft: false, body: image } }, args).status, 0);
  assert.equal(runEvent(ready, [...args, "--draft"]).status, 2);
});

test("GivenInvalidInvocation_WhenChecking_FailsExplicitly", () => {
  for (const args of [["--unknown"], ["--visual-change", "maybe"], ["--body", "/missing/visual-proof-body.md"],
    ["--stdin", "--draft", "--draft"], ["--stdin", "--visual-change", "yes", "--visual-change", "pr-ci-only"]]) {
    const result = spawnSync(process.execPath, [checker, ...args], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.notEqual(result.stderr.trim(), "");
  }
});

test("GivenMalformedEvent_WhenChecking_FailsExplicitly", () => {
  const result = spawnSync(process.execPath, [checker, "--event", __filename], { encoding: "utf8" });
  assert.equal(result.status, 2, "invalid JSON must fail, not pass as an empty PR");
});

for (const [file, status] of [["image.json", 0], ["null.json", 1], ["missing.json", 2]]) {
  test(`Given${file}_WhenCheckingEvent_ReturnsExpectedStatus`, () => {
    const result = spawnSync(process.execPath, [checker, "--event", path.join(__dirname, "../tests/fixtures/pr-visual-proof", file)], { encoding: "utf8" });
    assert.equal(result.status, status, result.stderr);
  });
}

test("GivenTemplateOnly_WhenCheckingBody_RejectsInstructionsAsProof", () => {
  const result = spawnSync(process.execPath, [checker, "--body", path.join(path.dirname(checker), "resources/pull-request-template.md")], { encoding: "utf8" });
  assert.equal(result.status, 1, result.stdout);
});

for (const [file, classification, status] of [
  ["inline-proof.html", "yes", 0],
  ["nonvisual.md", "no", 0],
  ["nonvisual.md", "yes", 1],
]) {
  test(`Given${file}_WhenClassified${classification}_ChecksFixtureBody`, () => {
    const result = spawnSync(process.execPath, [checker, "--body", path.join(__dirname, "../tests/fixtures/pr-visual-proof", file), "--visual-change", classification], { encoding: "utf8" });
    assert.equal(result.status, status, result.stderr);
  });
}

test("GivenTheExampleWorkflow_WhenCopiedToAPublicRepository_StartsAndRunsOnlyTheBaseChecker", () => {
  const workflow = fs.readFileSync(path.join(path.dirname(checker), "resources/pr-visual-proof.yml"), "utf8");
  assert.match(workflow, /^  pull_request:$/mu);
  assert.doesNotMatch(workflow, /^\s*pull_request_target:/mu, "GitHub blocks this event in public repositories");
  assert.match(workflow, /^    types: \[.*\bedited\b.*\]$/mu, "an edited description must rerun the check");
  assert.match(workflow, /^          ref: \$\{\{ github\.event\.pull_request\.base\.ref \}\}$/mu, "base.sha can predate the checker on a pull request that was already open");
  assert.match(workflow, /^permissions:\n  contents: read\n\n/mu);
});

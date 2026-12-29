#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "..");
const skillPath = path.join(repoRoot, "plugins", "desk", "skills", "git-hygiene", "SKILL.md");

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function read(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function section(markdown, title) {
  const heading = `## ${title}\n\n`;
  const start = markdown.indexOf(heading);
  assert.notEqual(start, -1, `git-hygiene must include the ${title} section`);
  const contentStart = start + heading.length;
  const nextLevelTwo = markdown.indexOf("\n## ", contentStart);
  const nextLevelOne = markdown.indexOf("\n# ", contentStart);
  const candidates = [nextLevelTwo, nextLevelOne].filter((index) => index !== -1);
  const end = candidates.length > 0 ? Math.min(...candidates) : markdown.length;
  return markdown.slice(contentStart, end).trim();
}

function subsection(markdown, title) {
  const heading = `### ${title}\n`;
  const start = markdown.indexOf(heading);
  assert.notEqual(start, -1, `git-hygiene must include the ${title} subsection`);
  const rest = markdown.slice(start + heading.length);
  const end = rest.search(/\n#{2,3} /u);
  return end === -1 ? rest : rest.slice(0, end);
}

function main() {
  const skill = read(skillPath);
  const codeRepos = section(skill, "Code repos");
  const neverLeaveStateBehind = section(skill, "Never leave state behind");

  for (const phrase of [
    "The task's recorded source is its channel",
    "before the first write or worktree",
    "verify the checkout is on that channel",
    "branch relationship",
    "relevant version surface",
    "A commit hash is evidence only",
    "There is no frozen candidate",
  ]) {
    assert.match(codeRepos, new RegExp(escapeRegExp(phrase), "iu"), `Code repos must mention "${phrase}"`);
  }
  assert.doesNotMatch(codeRepos, /frozen (?:task )?refs?|frozen base|frozen SHA|pinned or frozen/iu, "Code repos must not treat a frozen ref as task authority");

  const deliveryPolicy = skill.split("\n").find((line) => line.includes("Neither technical access nor a provider's finishing options extends publication authority"));
  assert.ok(deliveryPolicy, "git-hygiene must retain its publication-authority paragraph");
  assert.match(deliveryPolicy, /Where the recorded repository or task policy requires human approval, wait for it/u, "human gates must follow the recorded policy");
  assert.match(deliveryPolicy, /An intentional alpha-only endpoint still forbids plugin main merge/u, "intentional alpha-only authority must remain binding");
  assert.match(deliveryPolicy, /Neither technical access nor a provider's finishing options extends publication authority/u, "access must not expand publication authority");
  assert.doesNotMatch(deliveryPolicy, /This release's alpha-only exception|Production ADO delivery/u, "Generic guidance must not impose a task-specific release or employer-specific rule");

  const localDelivery = skill.split("\n").find((line) => line.startsWith("When someone wants a fix committed locally"));
  assert.ok(localDelivery, "git-hygiene must say where a local-only fix ends up");
  for (const phrase of [
    "in the checkout they gave you, on the branch it was on when you started",
    "`git merge --ff-only --no-overwrite-ignore` once that checkout is clean, still on that branch, in no unfinished Git operation and nobody else is writing in it",
    "start it from the commit their checkout is on, so that only your fix moves across",
    "leave their checkout as it is and keep your commit",
    "open your reply by saying that their checkout doesn't have the fix yet",
  ]) {
    assert.ok(localDelivery.includes(phrase), `local-only delivery must mention "${phrase}"`);
  }

  const uncommittedDelivery = subsection(skill, "Work in a folder with nothing to commit");
  for (const phrase of [
    "work in that folder. Only helpers you split the job between need side worktrees",
    "Don't pull, rebase or switch branches there",
    "They stop you only on the lines you both need",
    "finished when the files there have changed",
    "no reason to leave the result in a side copy or to wait for word",
    "Run `git status` there first",
    "read each file again just before you change it",
    "Keep unsaved changes that aren't yours",
    "If those lines are the person's own, make the change they asked for and keep the rest of their edit",
    "If they're another agent's, leave them, finish everything else and message that agent now",
    "If you can't tell whose they are, leave them, finish everything else and ask the person in your reply",
    "If a rebase, merge or other Git operation is unfinished there,** leave the folder alone until it ends",
    "Work in a side copy meanwhile and message whoever is running it now",
    "work in the folder and leave the operation open for them",
    "If you or your helpers worked in a side copy,** bring every change over before you report",
    "including new, deleted and Git-ignored files",
    "Copy a file across only if the folder still has the version you started from. Otherwise make your edits in the folder's version",
    "Build it in that folder and check the result there",
    "first save a copy of that file outside the folder, and tell whoever made those changes, and the person, where it is",
    "If the result includes another agent's unfinished work, say so",
    "open your reply by saying what is missing, why, and where it is",
    "find out whether they've been asked",
    "If they haven't, ask them now, or tell the person that nobody has",
  ]) {
    assert.ok(uncommittedDelivery.includes(phrase), `delivery without a commit must mention "${phrase}"`);
  }
  for (const phrase of [
    "If nothing is to be committed, [leave the folder's branch where it is](#work-in-a-folder-with-nothing-to-commit)",
    "[stays in that folder](#work-in-a-folder-with-nothing-to-commit)",
    "Changes by another agent still at work there are expected: leave them and carry on",
  ]) {
    assert.ok(skill.includes(phrase), `git-hygiene's other rules must allow for shared folders: "${phrase}"`);
  }
  const preflight = fs.readFileSync(path.join(repoRoot, "plugins", "desk", "skills", "preflight-actions", "SKILL.md"), "utf8");
  assert.match(preflight, /Lines another agent is changing are theirs[^.]*; the rest of a file or folder you share isn't held/u, "preflight-actions must agree with git-hygiene about a shared folder");

  const attribution = subsection(skill, "AI-attribution strip");
  for (const phrase of [
    "Operator authorship overrides repository conventions",
    "flag it on first encounter",
    "`Co-Authored-By:` naming any agent",
    "`Generated with Copilot`",
    "`Built by Copilot`",
    "`Generated with Claude Code`",
  ]) {
    assert.match(attribution, new RegExp(escapeRegExp(phrase), "iu"), `AI-attribution strip must mention "${phrase}"`);
  }
  for (const trailer of ["Co-Authored-By: GitHub Copilot <x>", "Generated with Copilot", "Built by Copilot", "Generated with Claude Code", "Co-authored with Claude"]) {
    const scan = attribution.match(/grep -[a-zA-Z]*E "([^"]+)"/u);
    assert.ok(scan, "AI-attribution strip must ship a grep scan");
    assert.match(trailer, new RegExp(scan[1], "iu"), `the scan must catch "${trailer}"`);
  }

  const diffScope = subsection(skill, "Diff-scope scan");
  for (const phrase of ["exactly the lines required", "Polish is a separate, named activity", "slower review"]) {
    assert.match(diffScope, new RegExp(escapeRegExp(phrase), "iu"), `Diff-scope scan must mention "${phrase}"`);
  }
  assert.doesNotMatch(skill, /principles\.md|Invariant \d/u, "git-hygiene must own its rules, not cite principles.md");

  // The prose stays unwrapped: outside code fences, no line continues the prose unit above it.
  let inCode = false;
  let previousProse = false;
  const continuations = [];
  for (const [index, line] of skill.split("\n").entries()) {
    if (/^\s*```/u.test(line)) { inCode = !inCode; previousProse = false; continue; }
    if (inCode) continue;
    const structural = /^\s*$|^\s*(#|\||>|<|[-*+] |\d+\. |---\s*$)/u.test(line);
    if (!structural && previousProse && index > 0) continuations.push(index + 1);
    previousProse = line.trim() !== "" && !/^\s*(#|\||>|<|---\s*$)/u.test(line);
  }
  assert.deepEqual(continuations.filter((line) => line > 10), [], "git-hygiene prose must not be hard-wrapped");
  assert.doesNotMatch(skill, /\b(?:safe|force)- (?:conditions|push)/u, "git-hygiene must not keep hyphen-join artifacts from the unwrap");

  for (const phrase of [
    "Never move a branch ref in place with `git update-ref` or an equivalent under a dirty checkout",
    "clean temporary worktree based on the current remote destination",
    "replay only the exact task-owned change",
    "explicit staged-path allowlist",
    "git diff --cached --name-status",
    "full staged diff",
  ]) {
    assert.match(
      neverLeaveStateBehind,
      new RegExp(escapeRegExp(phrase), "iu"),
      `Never leave state behind must mention "${phrase}"`,
    );
  }

  const forcePush = section(skill, "Force-push — requires explicit operator permission");
  assert.doesNotMatch(
    skill,
    /may force-push without asking again/iu,
    "git-hygiene must not retain the personal-namespace no-ask force-push exception",
  );
  for (const phrase of [
    "git rm --cached <path>",
    "commit the removal, and push normally",
    "explicit operator permission every time",
    "--force-with-lease",
    "open-PR status cannot be verified",
    "that note is not the operator's permission",
  ]) {
    assert.match(
      forcePush,
      new RegExp(escapeRegExp(phrase), "iu"),
      `Force-push section must mention "${phrase}"`,
    );
  }

  const targetedStaging = subsection(skill, "Targeted staging — never `git add -A` in a shared or multi-track workspace");
  for (const phrase of ["120000", "node_modules", "without unstaging or deleting another writer's work"]) {
    assert.match(
      targetedStaging,
      new RegExp(escapeRegExp(phrase), "iu"),
      `Targeted staging must mention "${phrase}"`,
    );
  }

  console.log("git-hygiene contract passed.");
}

main();

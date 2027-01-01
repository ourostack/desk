"use strict";

const { spawnSync } = require("node:child_process");
const path = require("node:path");

const repositoryName = /^[\w.-]+\/[\w.-]+$/u;
const sourcePath = value => typeof value === "string" && value.length > 0 && !value.includes("\\") && !value.includes("\0") &&
  value.split("/").every(part => part !== "" && part !== "." && part !== "..");
const advisory = "Eval overlap: advisory only; whichever change lands second may need to run the shared suites again. Agree an order before paying for runs.";

function overlapAdvice(entries, root, run = spawnSync) {
  if (!entries.length) return ["Eval overlap: no selected suites overlap an open pull request."];
  let reason = "cannot identify this checkout's GitHub repository";
  const lines = [];
  try {
    const git = args => {
      const result = run("git", args, { cwd: root, encoding: "utf8", timeout: 10000, windowsHide: true });
      return result.status === 0 ? result.stdout.trim() : null;
    };
    const remote = git(["remote", "get-url", "origin"]);
    const repository = remote?.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/u)?.[1];
    if (!repositoryName.test(repository ?? "")) throw new Error(reason);
    const branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const deadline = Date.now() + 60000;
    const api = (endpoint, paged = false) => {
      if (Date.now() >= deadline) {
        reason = "the read exceeded one minute";
        throw new Error(reason);
      }
      reason = "GitHub could not be read (check the selected gh login, allowance and connection)";
      const result = run("gh", ["api", endpoint, ...(paged ? ["--paginate", "--slurp"] : [])], {
        cwd: root, encoding: "utf8", timeout: Math.min(15000, deadline - Date.now()), maxBuffer: 32 * 1024 * 1024, windowsHide: true,
      });
      if (result.status !== 0) {
        if (result.error?.code === "ETIMEDOUT") reason = "a GitHub read timed out";
        throw new Error(reason);
      }
      reason = "GitHub returned an incomplete or unreadable response";
      const value = JSON.parse(result.stdout);
      if (!paged) return value;
      if (!Array.isArray(value) || !value.length || !value.every(Array.isArray)) throw new Error(reason);
      return value.flat();
    };
    const pulls = api(`repos/${repository}/pulls?state=open&per_page=100`, true);
    for (const pull of pulls) {
      if (!Number.isSafeInteger(pull.number) || pull.number < 1 || pull.state !== "open" ||
          !/^[a-f0-9]{40}$/u.test(pull.head?.sha ?? "") || !repositoryName.test(pull.head?.repo?.full_name ?? "")) throw new Error(reason);
      if (branch !== null && pull.head.repo.full_name === repository && pull.head.ref === branch) continue;
      const files = api(`repos/${repository}/pulls/${pull.number}/files?per_page=100`, true);
      if (!files.every(file => sourcePath(file.filename) && (file.previous_filename === undefined || sourcePath(file.previous_filename)))) throw new Error(reason);
      const changed = new Set(files.flatMap(file => [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])]));
      const shared = [];
      const sourceOnly = [];
      for (const entry of entries) {
        const declaration = path.relative(root, entry.file).replaceAll(path.sep, "/");
        // A changed declaration covers sources the peer adds, without another API read.
        if (changed.has(declaration) || changed.has(`evals/receipts/${entry.suite.id}.json`)) shared.push(entry.suite.id);
        else if (entry.suite.sources.some(source => changed.has(source))) sourceOnly.push(entry.suite.id);
      }
      const current = api(`repos/${repository}/pulls/${pull.number}`);
      reason = `#${pull.number} changed while being read, or its file list was incomplete`;
      if (current.head?.sha !== pull.head.sha || current.state !== "open" ||
          !Number.isSafeInteger(current.changed_files) || current.changed_files !== files.length || files.length >= 3000) throw new Error(reason);
      reason = "GitHub returned an incomplete or unreadable response";
      if (shared.length) lines.push(`Eval overlap: #${pull.number} shares ${shared.length} suite${shared.length === 1 ? "" : "s"}: ${shared.sort().join(", ")}.`);
      if (sourceOnly.length) lines.push(`Eval overlap: #${pull.number} changes sources for ${sourceOnly.length} ${shared.length ? "additional " : ""}suite${sourceOnly.length === 1 ? "" : "s"}: ${sourceOnly.sort().join(", ")}.`);
    }
    if (!lines.length) return ["Eval overlap: no selected suites overlap an open pull request."];
    return [...lines, advisory];
  } catch {
    return [...lines, ...(lines.length ? [advisory] : []), `Eval overlap unavailable: ${reason}. Other overlaps may remain unread. Advisory only; no run blocked. Read \`gh api rate_limit\`, then retry \`node scripts/skill-evals.cjs run --changed --dry-run\` when reads are available.`];
  }
}

module.exports = { overlapAdvice };

#!/usr/bin/env node
"use strict";

// Every reason Desk can put in a published number has to have display text in the factory store (ourostack/factory),
// because the store's site build stops on a reason it has no words for. The store went red for hours when Desk added
// `no_turn_records` and the store had no text for it. This check reads the store's text table (a shallow, read-only
// fetch of site/src/format.js at main) and fails, naming each reason, when Desk can emit one the store does not carry.
//
// Exit codes: 0 every reason has text; 1 a reason has no text, the store could not be read (reported as NOT CHECKED:
// unknown never passes, and the store lives on GitHub, so an unreachable store means CI is impaired anyway), or the
// store's file no longer has a reason table this check can read.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const repoRoot = path.resolve(__dirname, "..");
const STORE_PATH = "site/src/format.js";
const STORE_REPO = "https://github.com/ourostack/factory";
const DEFAULT_URL = `https://raw.githubusercontent.com/ourostack/factory/main/${STORE_PATH}`;
const CONTENTS_URL = `https://api.github.com/repos/ourostack/factory/contents/${STORE_PATH}?ref=main`;
const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 20_000;

/** The reason codes the store's `REASON_TEXT` table carries, or null when the file has no such table. */
function storeReasonCodes(source) {
  const table = /const REASON_TEXT = \{([\s\S]*?)\n\s*\};/u.exec(String(source));
  if (table === null) return null;
  const codes = new Set([...table[1].matchAll(/^\s*([A-Za-z0-9_]+)\s*:/gmu)].map((match) => match[1]));
  return codes.size === 0 ? null : codes;
}

/** `{ state: "checked", missing }` or `{ state: "unreadable" }` for Desk's reason codes against the store's source text. */
function compareReasons({ deskReasons, storeSource }) {
  const codes = storeReasonCodes(storeSource);
  if (codes === null) return { state: "unreadable" };
  return { state: "checked", missing: [...deskReasons].filter((reason) => !codes.has(reason)).sort() };
}

/**
 * Every reason the store can be asked to display, from all of Desk's reason sources: the report's table (facts, report,
 * outcome, label and attention-rollup reasons), the attention figure's own reasons and their text, and the published
 * facts' `unavailableReason` enum. A new reason in any of them is checked. The store keeps all of these in one table
 * (`REASON_TEXT` in site/src/format.js); its other word lists (refusal and return categories) are not reasons.
 */
async function deskReasonCodes(root) {
  const factory = (file) => import(pathToFileURL(path.join(root, "plugins", "desk", "mcp", "src", "factory", file)).href);
  const [report, attention, schema] = await Promise.all([factory("pipeline/report.js"), factory("pipeline/attention.js"), factory("schema.js")]);
  return [...new Set([
    ...Object.keys(report.REASON_TEXT),
    ...Object.keys(report.ATTENTION_REASON_TEXT),
    ...attention.ATTENTION_REASONS,
    ...schema.ENUMS.unavailableReason,
  ])].sort();
}

/** A fresh bare clone keeps the checkout's credentials out of Git and never checks out or runs the store's code. */
function readStoreFromGit(exec, timeoutMs) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "desk-factory-reasons-"));
  try {
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_EXEC_PATH: process.env.GIT_EXEC_PATH,
      HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: cwd,
      GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https",
    };
    const deadline = performance.now() + timeoutMs;
    const git = (...args) => exec("git", args, {
      cwd, env, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      timeout: Math.max(1, Math.ceil(deadline - performance.now())),
    });
    git("clone", "--quiet", "--template=", "--bare", "--depth=1", "--no-tags", "--single-branch", "--branch", "main", "--filter=blob:none", `${STORE_REPO}.git`, ".");
    const revision = git("rev-parse", "--verify", "refs/heads/main^{commit}").trim();
    const source = git("cat-file", "blob", `${revision}:${STORE_PATH}`);
    return { source, url: `${STORE_REPO}/blob/${revision}/${STORE_PATH}` };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/** Only a transient default raw read can spend the next attempt on Git. A refusal on either transport is final. */
async function fetchStoreSource({ url, fetchImpl = fetch, exec = execFileSync, attempts = FETCH_ATTEMPTS, timeoutMs = FETCH_TIMEOUT_MS }) {
  let error = "no attempt was made";
  const target = url || DEFAULT_URL;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let response;
    try {
      const options = { signal: AbortSignal.timeout(timeoutMs), credentials: "omit" };
      if (target === CONTENTS_URL) options.headers = { Accept: "application/vnd.github.raw+json" };
      response = await fetchImpl(target, options);
      if (response.ok) return { source: await response.text(), url: target };
      error = `HTTP ${response.status}`;
      if (![408, 500, 502, 503, 504].includes(response.status)) break;
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
      if (response) break;
      if (caught?.name !== "TimeoutError") continue;
      error = "timed out";
    }
    if (!url && attempt < attempts) {
      const first = `GitHub raw file: ${error}.`;
      try {
        const store = readStoreFromGit(exec, timeoutMs);
        return { ...store, evidence: `${first} Git read ${store.url}.` };
      } catch (caught) {
        // Git diagnostics can include credentials or local paths. Report only the status.
        const http = /URL returned error: ([45]\d\d)\b/u.exec(caught.stderr);
        const failure = http ? `failed with HTTP ${http[1]}` : caught.code === "ETIMEDOUT" ? "timed out" : "failed";
        return { error: `${first} Git read ${failure}`, url: `${STORE_REPO}/blob/main/${STORE_PATH}` };
      }
    }
  }
  return target === url ? { error } : { error, url: target };
}

/** Runs the check and returns `{ code, lines, summary }`; `lines` are workflow log lines. */
async function run({ env = process.env, root = repoRoot, fetchImpl, exec, attempts, timeoutMs } = {}) {
  let url = env.FACTORY_REASON_TEXT_URL || DEFAULT_URL;
  const deskReasons = await deskReasonCodes(root);
  let storeSource, evidence;
  if (env.FACTORY_REASON_TEXT_FILE) {
    storeSource = fs.readFileSync(env.FACTORY_REASON_TEXT_FILE, "utf8");
  } else {
    const fetched = await fetchStoreSource({ url: env.FACTORY_REASON_TEXT_URL, fetchImpl, exec, attempts, timeoutMs });
    url = fetched.url ?? url;
    if (fetched.error !== undefined) {
      const message = `Factory store reason text NOT CHECKED: could not read ${url} (${fetched.error}). Desk's ${deskReasons.length} reasons were not compared with the store, so this is not a pass and the step fails.`;
      return { code: 1, lines: [`::error title=Factory store reason text not checked::${message}`], summary: `## Factory store reason text: NOT CHECKED\n\n${message}\n` };
    }
    storeSource = fetched.source;
    evidence = fetched.evidence;
  }
  const report = checkStore({ deskReasons, storeSource, url });
  if (evidence) {
    report.lines.unshift(evidence);
    report.summary += `\n${evidence}\n`;
  }
  return report;
}

function checkStore({ deskReasons, storeSource, url }) {
  const result = compareReasons({ deskReasons, storeSource });
  if (result.state === "unreadable") {
    const message = `Factory store reason text could not be read: ${url} has no \`const REASON_TEXT = {...}\` table this check understands. The store moved or renamed its reason table; update scripts/check-factory-reason-text.cjs to read the new place, so Desk reasons are checked again.`;
    return { code: 1, lines: [`::error title=Factory store reason text unreadable::${message}`], summary: `## Factory store reason text: NOT CHECKED\n\n${message}\n` };
  }
  if (result.missing.length > 0) {
    const lines = result.missing.map((reason) => `::error title=Factory store has no text for a Desk reason::Desk can emit the reason \`${reason}\`, and the factory store (${url}) has no display text for it, so the store's site build will stop on it. Add \`${reason}\` to REASON_TEXT in ourostack/factory site/src/format.js before this merges.`);
    return { code: 1, lines, summary: `## Factory store reason text: FAILED\n\nThe store has no display text for: ${result.missing.map((reason) => `\`${reason}\``).join(", ")}.\n` };
  }
  return { code: 0, lines: [`Factory store reason text: all ${deskReasons.length} Desk reasons have display text in the store.`], summary: `## Factory store reason text: checked\n\nAll ${deskReasons.length} Desk reasons have display text in the store.\n` };
}

module.exports = { compareReasons, deskReasonCodes, fetchStoreSource, run, storeReasonCodes };

/* istanbul ignore else -- the module is imported only by tests, which call run() directly */
if (require.main === module) {
  run().then(({ code, lines, summary }) => {
    for (const line of lines) console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    process.exitCode = code;
  }).catch((error) => {
    console.error(`::error title=Factory store reason text check failed::${error.stack}`);
    process.exitCode = 1;
  });
}

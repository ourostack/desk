#!/usr/bin/env node
// ax: read-only. It reads the PR body from stdin or a file and prints a verdict; it changes nothing.
"use strict";
const fs = require("node:fs");

// An Error carrying the stable `code` printed before its message.
const coded = (code, message, ErrorType = Error) => Object.assign(new ErrorType(message), { code });

function visibleBody(body) {
  let fence = null;
  return body.replace(/<!--[\s\S]*?(?:-->|$)/gu, "").split(/\r?\n/u).filter((line) => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      return false;
    }
    return !fence && !/^(?: {4}|\t)/u.test(line);
  }).join("\n").replace(/(`+)[\s\S]*?\1/gu, "");
}

// Temporary signed renderer URLs (private-user-images, jwt/token) expire in minutes; the canonical github.com/user-attachments/assets URL is the stored reference. GitHub blob/raw and tokenised URLs need the viewer's repository session, which mobile and chat clients often lack.
function authGatedGitHubUrl(url) {
  const host = url.hostname.toLowerCase();
  return host === "raw.githubusercontent.com" ||
    host.endsWith(".githubusercontent.com") && (url.searchParams.has("token") || url.searchParams.has("jwt")) ||
    host === "private-user-images.githubusercontent.com" ||
    (host === "github.com" || host === "www.github.com") && /^\/[^/]+\/[^/]+\/(?:blob|raw)\//iu.test(url.pathname);
}

function hostedImage(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !authGatedGitHubUrl(url) &&
      !/^(?:www\.)?example\.(?:com|org|net)$/iu.test(url.hostname) &&
      !/[<>{}]/u.test(value);
  } catch {
    return false;
  }
}

function validateClassification(value) {
  if (!["yes", "no", "unknown", "pr-ci-only"].includes(value)) {
    throw coded("usage", "--visual-change must be yes, no, unknown or pr-ci-only");
  }
}

// Require a plain first line so a folded section or an example cannot supply the note.
function namesPendingCapture(body) {
  const firstLine = body.split(/\r?\n/u, 1)[0];
  const target = /^Visual proof pending: This PR's CI is the only approved way to show ([\p{L}\p{N}' -]+)\. Embed a capture from that run before review\.$/u.exec(firstLine)?.[1];
  const words = target?.split(" ");
  return words?.length >= 2 && words.every((word) => /\p{L}/u.test(word)) &&
    !/\b(?:todo|tbd|placeholder|none)\b|^the (?:result|output|change)s?$/iu.test(target);
}

function checkVisualProof(body, visualChange = "unknown", draft = false) {
  if (typeof body !== "string") throw coded("usage", "PR body must be a string", TypeError);
  validateClassification(visualChange);
  const visible = visibleBody(body);
  // Ignore Markdown emphasis and list, quote and heading prefixes only when looking for blockers.
  const markers = visible.replace(/[*_~]/gu, "").replace(/^(?:[ \t>#+-]|\d+[.)][ \t]|\[[ xX]\][ \t])+/gmu, "");
  const visibleChange = visualChange === "yes" || visualChange === "pr-ci-only";
  if (visibleChange && /^No visual change:/imu.test(markers)) {
    return { ok: false, code: "visual-change-contradicts-reason", message: "A visible change cannot use No visual change; capture the changed surface with safe data." };
  }

  // An image elsewhere in the body cannot discharge an outstanding capture.
  const pending = markers.match(/^Visual proof pending\b/gimu);
  if (pending) {
    if (draft === true && visualChange === "pr-ci-only" && pending.length === 1 && namesPendingCapture(body)) {
      return { ok: true, message: "Draft only. Replace the note with an inline capture from this PR's CI run before review." };
    }
    return { ok: false, code: "no-visual-proof", message: "Replace the pending note with an inline capture. See PSH-010 if only this PR's CI can produce the result." };
  }

  const inlineImage = [...visible.matchAll(/(?<!\\)!\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:[ \t]+["'][^"\n]*["'])?\s*\)/gu)]
    .some((match) => hostedImage(match[1] ?? match[2]));
  const htmlImage = [...visible.matchAll(/(?<!\\)<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/giu)]
    .some(([tag]) => [...tag.slice(4, -1).matchAll(/\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu)]
      .some((attribute) => attribute[1].toLowerCase() === "src" && hostedImage(attribute[2] ?? attribute[3])));
  const references = new Map([...visible.matchAll(/^ {0,3}\[([^\]\n]+)\]:[ \t]*<?(https:\/\/[^\s>]+)>?(?:[ \t]+.*)?$/gmu)]
    .map((match) => [match[1].trim().toLowerCase(), match[2]]));
  const referenceImage = [...visible.matchAll(/(?<!\\)!\[([^\]\n]+)\]\[([^\]\n]*)\]/gu)]
    .some((match) => hostedImage(references.get((match[2] || match[1]).trim().toLowerCase())));
  if (inlineImage || htmlImage || referenceImage) {
    return { ok: true, message: "Inline image present; review its rendered content, privacy and relevance before publication." };
  }
  const reasons = [...visible.matchAll(/^No visual change:[ \t]*(.+)$/gmu)].map((match) => match[1].trim());
  const reason = reasons.find((value) => !/^(?:<|\[|todo\b|tbd\b|n\/a\b|none\b|reason\b)/iu.test(value) && value.split(/\s+/u).length >= 3);
  if (reason && !visibleChange) {
    return { ok: true, message: "No visual change reason present; review its accuracy against the full diff before publication." };
  }
  return { ok: false, code: "no-visual-proof", message: "Add a real rendered capture as an inline image, or No visual change: <specific accurate reason> for nonvisual work. Links, comments and code examples do not count." };
}

function main(argv) {
  let source;
  let sourcePath;
  let visualChange;
  let draft = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (["--stdin", "--body", "--event"].includes(arg)) {
      if (source) throw coded("usage", "Choose exactly one of --stdin, --body <file> or --event <file>");
      source = arg;
      if (arg !== "--stdin") {
        sourcePath = argv[++index];
        if (!sourcePath || sourcePath.startsWith("--")) throw coded("usage", `${arg} requires a file`);
      }
    } else if (arg === "--visual-change") {
      if (visualChange !== undefined) throw coded("usage", "Pass --visual-change only once");
      visualChange = argv[++index];
      validateClassification(visualChange);
    } else if (arg === "--draft") {
      if (draft) throw coded("usage", "Pass --draft only once");
      draft = true;
    } else {
      throw coded("usage", `Unknown argument: ${arg}`);
    }
  }
  if (!source) throw coded("usage", "Usage: node check-visual-proof.cjs (--stdin | --body <file> | --event <file>) [--visual-change yes|no|unknown|pr-ci-only] [--draft]");
  if (source === "--event" && draft) throw coded("usage", "Omit --draft with --event; the event supplies draft status");
  let body = fs.readFileSync(source === "--stdin" ? 0 : sourcePath, "utf8");
  if (source === "--event") {
    const event = JSON.parse(body);
    if (!event.pull_request || !Object.hasOwn(event.pull_request, "body")) throw coded("bad-event", "Event must contain pull_request.body");
    body = event.pull_request.body ?? "";
    draft = event.pull_request.draft === true && ["opened", "reopened", "edited", "synchronize", "converted_to_draft"].includes(event.action);
  }
  const result = checkVisualProof(body, visualChange, draft);
  if (result.ok) console.log(result.message);
  else console.error(`${result.code}: ${result.message}`);
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`${/^[a-z-]+$/u.test(error.code) ? error.code : "unreadable-input"}: Visual-proof check failed: ${error.message}`);
    process.exitCode = 2;
  }
}

module.exports = { checkVisualProof, main };

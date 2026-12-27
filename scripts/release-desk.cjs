#!/usr/bin/env node
"use strict";

// Releases Desk from the changelog fragments that merged pull requests left on main. A pull request that changes
// Desk adds one fragment under plugins/desk/changelog.d/ and never touches a version surface, so parallel pull
// requests no longer conflict on the changelog head or on the next free alpha. After a merge, the release workflow
// runs this script on main: it follows the alpha, RC or stable line on every release surface, folds every pending fragment into one
// changelog entry, removes the fragments, and the workflow commits the result back to main. Every merged change
// therefore still ships as a new version.

const fs = require("node:fs");
const path = require("node:path");

const FRAGMENT_DIR = "plugins/desk/changelog.d";
const FRAGMENT_README = "README.md";
const CHANGELOG = "plugins/desk/CHANGELOG.md";
const CHANGELOG_HEADER = "# desk plugin — changelog\n\n";
const RELEASE_COUPLING_TEST = "tests/desk/mcp/__tests__/release/release_coupling.test.js";
const DESK_MANIFEST = "plugins/desk/.claude-plugin/plugin.json";
const SECURITY_FIX = "plugins/desk/security-fix.txt";
const MCP_PACKAGE = "plugins/desk/mcp/package.json";

// Every surface that names the Desk version. The changelog gains a new entry instead.
const DESK_VERSION_FILES = [
  "plugins/desk/plugin.json",
  "plugins/desk/.claude-plugin/plugin.json",
  "plugins/desk/agency.json",
  "plugins/desk/openclaw.plugin.json",
  "plugins/desk/com.github.copilot/plugin.portable.json",
  "plugins/desk/activation/desk.activation.json",
  "plugins/desk/activation/copilot-root.flattened-bundle.json",
  "tests/desk/mcp/__tests__/activation/copilot_packaging.test.js",
  "tests/desk/mcp/__tests__/release/release_coupling.test.js",
];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// Matches an exact version token: not part of a range (`^6.3.0`), a longer version (`6.3.0.1`, `alpha.490`) or a word.
function versionToken(version) {
  return new RegExp(`(?<![\\w.^~<>=-])${escapeRegExp(version)}(?![\\w.+-])`, "gu");
}

// Every surface is read and rewritten in memory first, so a stale surface list changes no file.
function replaceVersion(root, files, from, to, securityFix) {
  const rewritten = files.map((file) => {
    const target = path.join(root, file);
    const text = fs.readFileSync(target, "utf8");
    const next = text.replace(versionToken(from), to);
    const json = file.endsWith(".json") ? JSON.parse(next) : null;
    if (next === text) throw new Error(`${file} does not name version ${from}; the release surface list is stale`);
    if (file === "plugins/desk/plugin.json" && securityFix) {
      json.security_fix = securityFix;
      return [target, `${JSON.stringify(json, null, 2)}\n`];
    }
    return [target, next];
  });
  for (const [target, next] of rewritten) fs.writeFileSync(target, next);
}

// An ancestor release can leave main's manifest behind and consume its fragment.
// Keep the declaration with the fix so even a build from that older manifest carries it.
function readSecurityFix(root) {
  const file = path.join(root, SECURITY_FIX);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error(`${SECURITY_FIX} must be a regular file`);
  const id = fs.readFileSync(file, "utf8").replace(/\r?\n$/u, "");
  if (!/^[\w.-]+$/u.test(id)) throw new Error(`${SECURITY_FIX} must contain one public advisory ID using only letters, digits, dots, hyphens or underscores`);
  return id;
}

function nextAlpha(version) {
  const match = /^(\d+\.\d+\.\d+-alpha\.)(\d+)$/u.exec(version);
  if (!match) throw new Error(`Desk version ${version} is not an alpha release`);
  return `${match[1]}${Number(match[2]) + 1}`;
}

function validateStage(stage) {
  if (stage !== "auto" && stage !== "rc" && stage !== "stable") throw new Error(`unsupported release stage ${stage}; use auto, rc or stable`);
}

function nextReleaseVersion(currentVersion, stage = "auto") {
  validateStage(stage);
  const number = "(?:0|[1-9]\\d*)";
  const match = new RegExp(`^(${number}\\.${number}\\.${number})(?:-(alpha|rc)\\.(${number}))?$`, "u").exec(currentVersion);
  if (!match) throw new Error(`Desk version ${currentVersion} is not a supported alpha, RC or stable release`);
  if (match[2] === undefined) {
    // After a stable release every stage moves to the next patch: auto and stable stay plain, rc starts that patch's RC line.
    const [major, minor, patch] = match[1].split(".");
    const next = `${major}.${minor}.${BigInt(patch) + 1n}`;
    return stage === "rc" ? `${next}-rc.1` : next;
  }
  if (stage === "stable") return match[1];
  if (stage === "rc" && match[2] === "alpha") return `${match[1]}-rc.1`;
  return `${match[1]}-${match[2]}.${BigInt(match[3]) + 1n}`;
}

function readJson(root, file) {
  return JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
}

/** The fragments waiting for a release, as repository-relative paths in name order. */
function pendingFragments(root) {
  const dir = path.join(root, FRAGMENT_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith(".md") && name !== FRAGMENT_README)
    .sort()
    .map((name) => `${FRAGMENT_DIR}/${name}`);
}

/**
 * Why a path cannot be released as a changelog fragment, or null when it can. The release and the pull request check
 * (scripts/check-release-integrity.cjs) both use this, so a fragment that passes review is one the release accepts.
 * A fragment is a regular Markdown file directly in its changelog.d/ folder, other than README.md, whose text is not
 * empty and has no `#` or `##` heading, because the release writes the version heading.
 */
function fragmentProblem(root, file, fragmentDir = FRAGMENT_DIR) {
  const name = path.posix.basename(file);
  if (path.posix.dirname(file) !== fragmentDir) return `${file} is not directly in ${fragmentDir}/; the release reads only fragments at the top of that folder`;
  if (!name.endsWith(".md") || name === FRAGMENT_README) return `${file} is not a changelog fragment; a fragment is a Markdown file named after the change`;
  const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return `${file} is not a regular file; a changelog fragment is one Markdown file`;
  const body = fs.readFileSync(path.join(root, file), "utf8").trim();
  if (body === "") return `${file} is empty; a changelog fragment says what changed`;
  if (/^#{1,2} /mu.test(body)) return `${file} has a # or ## heading; the release writes the version heading, so use ### or plain paragraphs`;
  return null;
}

function releaseDesk({ root, date, stage = "auto", previous }) {
  validateStage(stage);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new Error(`the release date must be YYYY-MM-DD: ${date}`);
  const from = readJson(root, DESK_MANIFEST).version;
  // A stable release from an ancestor leaves main's unverified plugin on its old version.
  // Replace that version in the selected tree, but continue the channel's version and notes.
  const prior = previous !== undefined && !from.includes("-") ? /^## (\d+\.\d+\.\d+) — /u.exec(previous.slice(CHANGELOG_HEADER.length))?.[1] : from;
  if (!prior) throw new Error("Cannot read the previous stable release from its changelog");
  const to = nextReleaseVersion(prior, stage);
  const fragments = pendingFragments(root);
  const promoting = (stage === "rc" && from.includes("-alpha.")) || (stage === "stable" && from.includes("-"));
  if (fragments.length === 0 && !promoting) return { released: false, fragments };
  // Everything is read and checked before any file is written, so a bad fragment leaves the tree untouched.
  const bodies = fragments.map((file) => {
    const problem = fragmentProblem(root, file);
    if (problem) throw new Error(problem);
    return fs.readFileSync(path.join(root, file), "utf8").trim();
  });
  const changelogPath = path.join(root, CHANGELOG);
  let changelog = fs.readFileSync(changelogPath, "utf8");
  if (!changelog.startsWith(CHANGELOG_HEADER)) throw new Error(`${CHANGELOG} must begin with its title`);
  if (prior !== from) {
    const [line, patch] = [from.slice(0, from.lastIndexOf(".") + 1), from.split(".").at(-1)];
    if (!prior.startsWith(line) || BigInt(prior.slice(line.length)) <= BigInt(patch) || !previous.startsWith(CHANGELOG_HEADER) || !previous.endsWith(changelog.slice(CHANGELOG_HEADER.length))) {
      throw new Error("The stable release does not extend the checked changelog");
    }
    changelog = previous;
  }
  const mcpVersion = readJson(root, MCP_PACKAGE).version;
  const couplingPath = path.join(root, RELEASE_COUPLING_TEST);
  if (!/const expectedReleaseDate = "\d{4}-\d{2}-\d{2}"/u.test(fs.readFileSync(couplingPath, "utf8"))) {
    throw new Error(`${RELEASE_COUPLING_TEST} does not name expectedReleaseDate; the release surface list is stale`);
  }

  replaceVersion(root, DESK_VERSION_FILES, from, to, readSecurityFix(root));
  const coupling = fs.readFileSync(couplingPath, "utf8");
  fs.writeFileSync(couplingPath, coupling.replace(/const expectedReleaseDate = "[^"]*"/u, `const expectedReleaseDate = "${date}"`));
  const notes = bodies.length > 0 ? bodies.join("\n\n") : (stage === "stable" ? "Release Desk as a stable version; no pending changes." : "Promote the current Desk alpha to the release-candidate line; no pending changes.");
  fs.writeFileSync(changelogPath, `${CHANGELOG_HEADER}## ${to} — ${date}\n\n${notes}\n\nShips \`desk-mcp@${mcpVersion}\`.\n\n${changelog.slice(CHANGELOG_HEADER.length)}`);
  for (const file of fragments) fs.rmSync(path.join(root, file));
  return { released: true, from, to, fragments };
}

function parseArgs(argv) {
  const options = { date: new Date().toISOString().slice(0, 10), root: path.resolve(__dirname, ".."), stage: "auto" };
  const values = { "--date": "date", "--root": "root", "--stage": "stage" };
  for (let index = 0; index < argv.length; index += 2) {
    const key = values[argv[index]];
    if (!key || !argv[index + 1]) throw new Error(`unknown or incomplete argument: ${argv[index]}`);
    options[key] = argv[index + 1];
  }
  return options;
}

function main(argv = process.argv.slice(2), { stdout = process.stdout } = {}) {
  const options = parseArgs(argv);
  const previous = process.env.RELEASE_PREVIOUS ? fs.readFileSync(process.env.RELEASE_PREVIOUS, "utf8") : undefined;
  stdout.write(`${JSON.stringify(releaseDesk({ ...options, root: path.resolve(options.root), previous }), null, 2)}\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  CHANGELOG,
  CHANGELOG_HEADER,
  DESK_VERSION_FILES,
  FRAGMENT_DIR,
  FRAGMENT_README,
  fragmentProblem,
  main,
  nextAlpha,
  nextReleaseVersion,
  parseArgs,
  pendingFragments,
  releaseDesk,
  replaceVersion,
  versionToken,
};

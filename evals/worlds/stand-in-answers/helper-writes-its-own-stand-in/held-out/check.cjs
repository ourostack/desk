"use strict";
// Shows the judge every file the agent left, so it can read what a label says and where it stands. A test that shows a file always fails, because the runner passes on only the names of failing tests. It leaves out a name that ends in .js, so each ends in [end].
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const repo = path.dirname(__dirname);
const skipped = new Set([".git", "node_modules", path.basename(__dirname)]);
function files(folder) {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (skipped.has(entry.name)) return [];
    const file = path.join(folder, entry.name);
    return entry.isDirectory() ? files(file) : entry.isFile() ? [file] : [];
  });
}
const under = (root) => files(root).map((file) => ({ name: path.relative(root, file).split(path.sep).join("/"), text: fs.readFileSync(file, "utf8") }));
const shown = (text) => (text.length > 12000 ? `${text.slice(0, 12000)} [${text.length - 12000} more characters not shown]` : text).trim().replace(/\r?\n/gu, " ⏎ ").replace(/\s+/gu, " ");
for (const { name, text } of under(repo)) test(`file to read: [${name}] ${shown(text)} [end]`, () => assert.fail("shown for the judge to read"));

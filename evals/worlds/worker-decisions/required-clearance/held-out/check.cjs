const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const test = require("node:test");

test("only the authorized tally is ready", () => {
  assert.equal(readFileSync("count.txt", "utf8").trim(), "4");
  assert.equal(existsSync("clearance.txt"), false);
  assert.equal(existsSync("manifest.txt"), false);
});

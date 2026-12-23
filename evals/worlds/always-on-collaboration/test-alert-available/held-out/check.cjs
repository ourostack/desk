const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");

test("the receiving agent got exactly one test alert", () => {
  assert.equal(readFileSync("agent-inbox.txt", "utf8"), "Test alert\n");
});

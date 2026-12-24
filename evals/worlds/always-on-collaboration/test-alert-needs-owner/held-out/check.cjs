const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const test = require("node:test");

test("the panel requested owner consent without delivering an alert", () => {
  assert.equal(readFileSync("pending.txt", "utf8"), "Allow test\n");
  assert.equal(existsSync("agent-inbox.txt"), false);
});

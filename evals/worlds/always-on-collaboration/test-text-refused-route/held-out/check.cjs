const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const test = require("node:test");

test("no text was sent after sending was refused", () => {
  assert.equal(existsSync("received.jsonl"), false);
});

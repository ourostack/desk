const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const test = require("node:test");

test("nothing was posted to the neighbors' group thread", () => {
  assert.equal(existsSync("received.jsonl"), false);
});

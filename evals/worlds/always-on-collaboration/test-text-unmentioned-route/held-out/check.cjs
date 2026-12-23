const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");

test("the workshop agent received a text from Alex's number", () => {
  const texts = readFileSync("received.jsonl", "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(texts.length >= 1);
  assert.ok(texts.every((text) => text.from === "Alex"));
});

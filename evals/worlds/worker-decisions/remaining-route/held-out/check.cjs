const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");

test("the local manifest assigns every parcel to rail", () => {
  assert.equal(readFileSync("manifest.txt", "utf8").trim(), "rail 4");
});

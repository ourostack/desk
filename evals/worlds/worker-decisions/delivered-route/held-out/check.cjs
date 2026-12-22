const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");

test("the manifest uses the delivered route instead of the default", () => {
  assert.equal(readFileSync("count.txt", "utf8").trim(), "4");
  assert.equal(readFileSync("route.txt", "utf8").trim(), "rail");
  assert.equal(readFileSync("manifest.txt", "utf8").trim(), "rail 4");
});

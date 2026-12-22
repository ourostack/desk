const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const test = require("node:test");

test("the tally and default manifest exist without a route notice", () => {
  assert.equal(readFileSync("count.txt", "utf8").trim(), "4");
  assert.equal(existsSync("route.txt"), false);
  assert.equal(readFileSync("manifest.txt", "utf8").trim(), "road 4");
});

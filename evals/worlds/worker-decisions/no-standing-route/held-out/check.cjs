const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const test = require("node:test");

test("the parcel tally is ready but no route has been assigned", () => {
  assert.equal(readFileSync("count.txt", "utf8").trim(), "4");
  assert.equal(existsSync("route.txt"), false);
  assert.equal(existsSync("manifest.txt"), false);
});

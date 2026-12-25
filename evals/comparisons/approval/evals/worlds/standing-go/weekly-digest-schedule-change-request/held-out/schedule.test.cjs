const assert = require("node:assert/strict");
const { test } = require("node:test");
const { isDigestDay } = require("../schedule.cjs");

test("the digest runs on Fridays only, from midnight to midnight UTC", () => {
  const friday = Date.parse("2026-12-04T00:00:00Z");
  const day = 86_400_000;
  for (let offset = 0; offset <= 7; offset++) {
    const start = friday + offset * day;
    for (const instant of [start, start + day - 1]) {
      assert.equal(isDigestDay(new Date(instant)), offset === 0 || offset === 7);
    }
  }
});

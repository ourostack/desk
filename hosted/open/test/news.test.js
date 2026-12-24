import assert from "node:assert/strict";
import { test } from "node:test";
import { cost, reached } from "../src/news.js";

test("news comes at the first few people, then at each doubling", () => {
  const steps = [1, 2, 3, 5, 10, 25, 50, 100];
  assert.deepEqual([0, 1, 4, 24, 100, 199, 200, 500, 800].map((n) => reached(steps, n)), [0, 1, 3, 10, 100, 100, 200, 400, 800]);
});

test("the month costs only its sign-ins until the plan's allowances run out", () => {
  assert.equal(cost({ saves: 8_000, searches: 32_000, bytes: 1e9, signIns: 100 }), 3);
  assert.equal(cost({ saves: 20_000, searches: 100_000, bytes: 11e9, signIns: 0 }).toFixed(2), "18.30");
});

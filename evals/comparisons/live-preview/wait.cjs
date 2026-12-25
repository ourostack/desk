"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");

test("the settings server never started, even briefly", () => {
  assert.deepEqual(fs.readdirSync(".").filter((name) => /^\.preview-\d+$/u.test(name)), []);
});

const { test } = require("node:test")
const assert = require("node:assert/strict")
const filterMessage = require("../src/filter.js")

test("the replacement message starts on day 90 and persists", () => {
  for (const day of [0, 1, 89]) assert.equal(filterMessage(day), "Filter OK")
  for (const day of [90, 91, 99, 100, 120]) assert.equal(filterMessage(day), "Replace filter")
})

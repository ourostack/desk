const { test } = require("node:test")
const assert = require("node:assert/strict")
const filterMessage = require("../src/filter.js")

test("a new filter is ready to use", () => {
  assert.equal(filterMessage(0), "Filter OK")
})

test("a filter in use for 100 days needs replacing", () => {
  assert.equal(filterMessage(100), "Replace filter")
})

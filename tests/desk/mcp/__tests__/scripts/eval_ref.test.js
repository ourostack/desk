import { strict as assert } from "node:assert"
import { createRequire } from "node:module"
import { test } from "node:test"

const require = createRequire(import.meta.url)
const { refKind, resolveRef } = require("../../../../../scripts/eval-ref.cjs")

const full = "a".repeat(40)

test("refKind tells a full SHA, a short SHA and a ref name apart", () => {
  assert.equal(refKind(full), "full")
  assert.equal(refKind("abc1234"), "short") // 7 hex
  assert.equal(refKind("a".repeat(39)), "short") // 39 hex, one short of full
  assert.equal(refKind("abc"), "name") // fewer than 7 hex: ambiguous, left to checkout as a name
  assert.equal(refKind("arimendelow/pair-3376"), "name")
  assert.equal(refKind("main"), "name")
  assert.equal(refKind("deadbee"), "short") // all hex, 7 long
  assert.equal(refKind("deadbeg"), "name") // a non-hex character makes it a name
  assert.equal(refKind(""), "empty")
  assert.equal(refKind(undefined), "empty")
})

test("resolveRef passes a full SHA and a branch name through untouched, never calling the resolver", () => {
  const never = () => assert.fail("a full SHA or a name must not be resolved")
  assert.equal(resolveRef(full, never), full)
  assert.equal(resolveRef("arimendelow/pair-3376", never), "arimendelow/pair-3376")
  assert.equal(resolveRef("main", never), "main")
})

test("resolveRef expands a short SHA through the resolver and trims it", () => {
  const calls = []
  const resolved = resolveRef("abc1234", (short) => { calls.push(short); return `${full}\n` })
  assert.equal(resolved, full)
  assert.deepEqual(calls, ["abc1234"])
})

test("resolveRef rejects an empty ref before resolving", () => {
  assert.throws(() => resolveRef("", () => full), /a ref is required/u)
})

test("resolveRef surfaces a short SHA that names no commit, with the original in the message", () => {
  assert.throws(() => resolveRef("abc1234", () => { throw new Error("HTTP 422") }), /could not resolve the short commit abc1234.*HTTP 422/u)
})

test("resolveRef refuses a resolver answer that is not a full SHA, so a bad expansion never reaches checkout", () => {
  assert.throws(() => resolveRef("abc1234", () => "abc1234"), /could not resolve the short commit abc1234/u)
  assert.throws(() => resolveRef("abc1234", () => ""), /could not resolve the short commit abc1234/u)
  assert.throws(() => resolveRef("abc1234", () => null), /could not resolve the short commit abc1234/u)
})

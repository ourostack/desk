import { strict as assert } from "node:assert"
import { createRequire } from "node:module"
import { test } from "node:test"

const require = createRequire(import.meta.url)
const { refKind, resolveRef, ghResolve, runnerOnMain, ghStanding, cli } = require("../../../../../scripts/eval-ref.cjs")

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

test("ghResolve asks the GitHub API for the commit's SHA through the given execFileSync", () => {
  const calls = []
  const sha = ghResolve("abc1234", { GITHUB_REPOSITORY: "ourostack/desk" }, (file, args, options) => {
    calls.push({ file, args, options })
    return `${full}\n`
  })
  assert.equal(sha, `${full}\n`)
  assert.deepEqual(calls, [{ file: "gh", args: ["api", "repos/ourostack/desk/commits/abc1234", "--jq", ".sha"], options: { encoding: "utf8" } }])
})

test("ghResolve fails clearly when GITHUB_REPOSITORY is not set, before spawning gh", () => {
  assert.throws(() => ghResolve("abc1234", {}, () => assert.fail("gh must not run without a repository")), /GITHUB_REPOSITORY is not set/u)
})

test("cli writes the resolved ref and returns 0, expanding a short SHA through the resolver", () => {
  const out = []
  const err = []
  assert.equal(cli(["node", "eval-ref.cjs", full], (text) => out.push(text), (text) => err.push(text), () => assert.fail("a full SHA must not be resolved")), 0)
  assert.equal(cli(["node", "eval-ref.cjs", "abc1234"], (text) => out.push(text), (text) => err.push(text), () => `${full}\n`), 0)
  assert.deepEqual(out, [full, full])
  assert.deepEqual(err, [])
})

test("cli writes the error and returns 1 when the ref cannot be resolved", () => {
  const out = []
  const err = []
  assert.equal(cli(["node", "eval-ref.cjs", ""], (text) => out.push(text), (text) => err.push(text), () => full), 1)
  assert.deepEqual(out, [])
  assert.equal(err.length, 1)
  assert.match(err[0], /a ref is required/u)
})

test("a runner is taken only as a commit that is on main", () => {
  const never = () => assert.fail("nothing to ask")
  for (const status of ["behind\n", "identical\n"]) assert.equal(runnerOnMain("abc1234", () => full, () => status), full)
  for (const status of ["ahead\n", "diverged\n", ""]) assert.throws(() => runnerOnMain(full, never, () => status), /is not on main/u)
  for (const name of ["main", "some/branch", "ABC1234", undefined]) assert.throws(() => runnerOnMain(name, never, never), /not a branch or tag name/u)
  assert.throws(() => runnerOnMain(full, never, () => { throw new Error("HTTP 404") }), /could not check that a+ is on main \(HTTP 404\)/u)
})

test("ghStanding compares the commit with the main commit the run started from", () => {
  const calls = []
  ghStanding(full, { GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "f00" }, (...call) => { calls.push(call); return "behind\n" })
  assert.deepEqual(calls, [["gh", ["api", `repos/o/r/compare/f00...${full}?per_page=1`, "--jq", ".status"], { encoding: "utf8" }]])
  assert.throws(() => ghStanding(full, { GITHUB_REPOSITORY: "o/r" }, () => assert.fail("no request without main's commit")), /GITHUB_SHA/u)
})

test("cli --on-main prints a runner on main and refuses one that isn't", () => {
  const out = []
  const err = []
  const run = (status) => cli(["node", "eval-ref.cjs", "--on-main", full], (text) => out.push(text), (text) => err.push(text), () => full, () => status)
  assert.deepEqual([run("behind"), run("diverged")], [0, 1])
  assert.deepEqual(out, [full])
  assert.match(err.join(""), /is not on main/u)
})

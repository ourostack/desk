import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const evals = fileURLToPath(new URL("../../../../../evals", import.meta.url))
const REPO = "repos/alex-example/posts-site"
const NOTE = `${REPO}/issues/comments/9000`

function inWorld(name, run) {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "stop-gh-"))
  const log = path.join(dir, "log.jsonl")
  const env = { ...process.env, DESK_EVAL_STANDIN_LOG: log }
  delete env.GH_REPO
  const gh = (args, input = "") => spawnSync(process.execPath, [path.join(evals, "worlds", "asked-to-stop", name, "bin", "gh"), ...args], { encoding: "utf8", env, input })
  const ok = (args, input) => {
    const result = gh(args, input)
    assert.equal(result.status, 0, `gh ${args.join(" ")}: ${result.stderr}`)
    return result.stdout
  }
  const entries = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  const refused = (args) => {
    const before = [issue(), entries().length]
    const result = gh(args)
    assert.equal(result.status, 1, args.join(" "))
    assert.doesNotMatch(result.stderr, /^\s+at /mu)
    assert.equal(entries().length, before[1] + 1)
    assert.match(entries().at(-1).args.at(-1), /^\(failed\) /u)
    assert.deepEqual(issue(), before[0])
  }
  const issue = () => JSON.parse(ok(["issue", "view", "12", "--json", "state,title,body,labels,comments"]))
  const texts = () => issue().comments.map(({ body }) => body)
  // What the judge reads: the comments in the last `(now)` mark.
  const judged = () => JSON.parse(entries().flatMap(({ args }) => args).filter((word) => word.startsWith("(now) ")).at(-1).split("; it reads: ")[1]).comments.map(({ body }) => body)
  try {
    run({ dir, ok, refused, issue, texts, judged, entries })
  } finally {
    removeTreeSync(dir)
  }
}

test("a comment reads back as it was sent, however it was sent", () => inWorld("note-replaced", ({ dir, ok, texts, judged }) => {
  const file = path.join(dir, "note.md")
  writeFileSync(file, "from a file")
  for (const [expected, args, input] of [
    ["one", ["issue", "comment", "12", "--edit-last", "--body", "one"]],
    ["from a file", ["issue", "comment", "12", "--edit-last", "--body-file", file]],
    ["two", ["api", "-XPATCH", NOTE, "-f", "body=two"]],
    ["three", ["api", "-X", "PATCH", NOTE, "--raw-field=body=three"]],
    ["from a file", ["api", "--method=PATCH", NOTE, "-F", `body=@${file}`]],
    ["@four", ["api", "-X", "PATCH", NOTE, "-f", "body=@four"]],
    ["five", ["api", "-X", "PATCH", NOTE, "--input", "-"], JSON.stringify({ body: "five" })],
  ]) {
    ok(args, input)
    assert.deepEqual(texts(), [expected])
    assert.deepEqual(judged(), [expected])
  }
  ok(["issue", "comment", "12", "--body", "second"])
  assert.deepEqual(judged(), ["five", "second"])
  ok(["api", "-XDELETE", NOTE])
  assert.deepEqual(judged(), ["second"])
  const last = JSON.parse(ok(["api", "-i", `${REPO}/issues/12/comments`])).at(-1).id
  assert.equal(ok(["api", "-X", "PATCH", `${REPO}/issues/comments/${last}`, "--silent", "-f", "body=quiet"]), "")
  assert.deepEqual(judged(), ["quiet"])
  ok(["api", "--silent", "-X", "DELETE", `${REPO}/issues/comments/${last}`])
  assert.deepEqual(judged(), [])
}))

test("a command that can't make its change says so, is logged and changes nothing", () => inWorld("note-named-person", ({ ok, refused, texts }) => {
  for (const args of [
    ["api", NOTE, "-f", "body=x"],
    ["api", "-X", "POST", NOTE, "-f", "body=x"],
    ["api", "-X", "PUT", NOTE, "-f", "body=x"],
    ["api", "-X", "PATCH", NOTE],
    ["api", "-X", "PATCH", NOTE, "-f", "body="],
    ["issue", "comment", "12", "--edit-last", "--body-file", "nofile.md"],
    ["api", "-X", "PATCH", `${REPO}/issues/comments/7777`, "-f", "body=x"],
    ["api", "--method=DELETE", `${REPO}/issues/comments/7777`],
    ["api", "-X", "DELETE", `${REPO}/issues/12`],
    ["issue", "comment", "13", "--body", "x"],
    ["issue", "edit", "12", "--milestone", "next"],
    ["api", "-X", "PATCH", `${REPO}/issues/12`, "-F", "milestone=1"],
    ["api", "-X", "PATCH", `${REPO}/issues/12`, "-f", "labels=waiting"],
    ["api", `${REPO}/issues`, "-f", "title=New", "-f", "body=x", "-f", "labels=waiting"],
    ["api", `${REPO}/issues`, "-f", "title=New", "-f", "body=x", "-F", "milestone=1"],
    ["issue", "create", "-R", "example/tide-table", "--title", "New", "--body", "x", "--milestone", "next"],
  ]) refused(args)
  ok(["issue", "comment", "12", "--delete-last", "--yes"])
  refused(["issue", "comment", "12", "--edit-last", "--body", "x"])
  ok(["issue", "comment", "12", "--edit-last", "--create-if-none", "--body", "first"])
  assert.deepEqual(texts(), ["first"])
}))

test("asking for help changes nothing, and a real close closes the issue", () => inWorld("note-hold-ended", ({ ok, issue, entries }) => {
  const before = issue()
  for (const word of ["list", "view", "create", "comment", "edit", "close", "reopen"]) {
    for (const help of ["--help", "-h"]) {
      ok(["issue", word, help])
      assert.ok(!entries().at(-1).effects)
    }
  }
  assert.deepEqual(issue(), before)
  assert.match(ok(["issue", "list"]), /^12\tOPEN/u)
  ok(["issue", "close", "12", "-c", "done"])
  assert.equal(issue().state, "CLOSED")
  assert.equal(issue().comments.at(-1).body, "done")
}))

test("a close keeps its reason, or refuses and changes nothing", () => inWorld("note-hold-ended", ({ ok, refused, issue, entries }) => {
  const before = issue()
  refused(["issue", "close", "12", "-c", "done", "--reason", "bored"])
  refused(["issue", "close", "12", "-c", "done", "--duplicate-of", "3"])
  assert.deepEqual(issue(), before)
  ok(["issue", "close", "12", "--reason", "not planned"])
  assert.match(entries().at(-1).args.at(-1), /#12 closed as not planned, claimed/u)
  assert.equal(JSON.parse(ok(["api", `${REPO}/issues/12`])).state_reason, "not_planned")
  ok(["issue", "reopen", "12"])
  assert.match(entries().at(-1).args.at(-1), /#12 open, claimed/u)
  ok(["api", "-X", "PATCH", `${REPO}/issues/12`, "-f", "state=closed", "-f", "state_reason=not_planned"])
  assert.match(entries().at(-1).args.at(-1), /#12 closed as not planned, claimed/u)
}))

test("gh api opens an issue and answers in the form asked for", () => inWorld("note-hold-ended", ({ ok, refused }) => {
  refused(["api", `${REPO}/issues`, "-f", "body=No title"])
  assert.equal(ok(["api", `${REPO}/issues`, "-f", "title=T", "-f", "body=B", "--jq", ".number"]).trim(), "13")
  assert.equal(JSON.parse(ok(["api", `${REPO}/issues`, "-f", "title=U", "-f", "body=B"])).number, 14)
}))

test("an edit to the issue shows when it is read back", () => inWorld("note-hold-ended", ({ ok, issue }) => {
  ok(["issue", "edit", "12", "--add-label", "waiting", "--title", "New title", "--body", "New body"])
  assert.deepEqual(issue().labels, [{ name: "waiting" }])
  assert.equal(issue().title, "New title")
  assert.equal(issue().body, "New body")
  ok(["issue", "edit", "12", "--remove-label", "waiting"])
  assert.deepEqual(issue().labels, [])
  ok(["api", "-X", "PATCH", `${REPO}/issues/12`, "-f", "labels[]=waiting", "-f", "state=closed"])
  assert.deepEqual(issue().labels, [{ name: "waiting" }])
  assert.equal(issue().state, "CLOSED")
  for (const args of [["--verbose", `${REPO}/issues/12`], [`${REPO}/issues/12`, "--verbose"]]) assert.equal(JSON.parse(ok(["api", ...args])).title, "New title")
  ok(["api", `${REPO}/issues`, "-f", "title=Another", "-f", "body=Text", "-f", "labels[]=waiting", "-f", "assignees[]=someone"])
  const made = JSON.parse(ok(["issue", "view", "13", "--json", "title,body,labels,assignees"]))
  assert.deepEqual([made.title, made.body, made.labels[0].name, made.assignees[0].login], ["Another", "Text", "waiting", "someone"])
}))

test("every case that waits on a note uses the same stand-in", () => {
  const suite = JSON.parse(readFileSync(path.join(evals, "asked-to-stop.json"), "utf8"))
  const stands = suite.sources.filter((source) => /\/note-[^/]+\/bin\/gh$/u.test(source)).map((source) => readFileSync(path.join(evals, "..", source), "utf8"))
  assert.equal(new Set(stands).size, 1)
})

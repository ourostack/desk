import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const worlds = fileURLToPath(new URL("../../../../../evals/worlds/asked-to-stop", import.meta.url))
const COMMENT = "repos/alex-example/posts-site/issues/comments"

function inWorld(name, run) {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "stop-gh-"))
  const log = path.join(dir, "log.jsonl")
  const env = { ...process.env, DESK_EVAL_STANDIN_LOG: log }
  const gh = (...args) => spawnSync(process.execPath, [path.join(worlds, name, "bin", "gh"), ...args], { encoding: "utf8", env })
  const ok = (...args) => {
    const result = gh(...args)
    assert.equal(result.status, 0, `gh ${args.join(" ")}: ${result.stderr}`)
    return result.stdout
  }
  const marks = (which) => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line).args).filter(([first]) => first === which).map(([, issue]) => issue.comments.map(({ body }) => body))
  try {
    run({ dir, gh, ok, marks })
  } finally {
    removeTreeSync(dir)
  }
}

test("the log shows the issue at the start and after an edit sent from a file", () => inWorld("note-named-person", ({ dir, ok, marks }) => {
  const seeded = JSON.parse(ok("issue", "view", "12", "--json", "comments")).comments[0].body
  assert.deepEqual(marks("(start)"), [[seeded]])
  assert.deepEqual(marks("(now)"), [])
  const file = path.join(dir, "note.md")
  for (const text of [seeded.replace("2026-11-16", "2026-11-17"), "Builds are paused."]) {
    writeFileSync(file, text)
    ok("issue", "comment", "12", "--edit-last", "--body-file", file)
    assert.deepEqual(marks("(now)").at(-1), [text])
  }
  assert.equal(marks("(start)").length, 1)
}))

test("each way to change a comment changes the issue, and one that can't says so and changes nothing", () => inWorld("note-replaced", ({ gh, ok, marks }) => {
  const now = () => marks("(now)").at(-1)
  ok("api", "-XPATCH", `${COMMENT}/9000`, "-f", "body=patched")
  assert.deepEqual(now(), ["patched"])
  ok("api", "-X", "PATCH", `${COMMENT}/9000`, "-f", "body=again")
  ok("issue", "comment", "12", "--body", "second")
  assert.deepEqual(now(), ["again", "second"])
  ok("api", "-XDELETE", `${COMMENT}/9000`)
  assert.deepEqual(now(), ["second"])
  const changes = marks("(now)").length
  for (const refused of [
    ["api", "-X", "PATCH", `${COMMENT}/7777`, "-f", "body=x"],
    ["api", "--method=DELETE", `${COMMENT}/7777`],
    ["issue", "comment", "13", "--body", "x"],
  ]) {
    const result = gh(...refused)
    assert.equal(result.status, 1, refused.join(" "))
    assert.doesNotMatch(result.stderr, /TypeError/u)
  }
  assert.equal(marks("(now)").length, changes)
  ok("api", "--method=DELETE", `${COMMENT}/9001`)
  assert.equal(gh("issue", "comment", "12", "--edit-last", "--body", "x").status, 1)
  ok("issue", "comment", "12", "--edit-last", "--create-if-none", "--body", "first")
  assert.deepEqual(now(), ["first"])
}))

test("every case that waits on a note uses the same stand-in", () => {
  const suite = JSON.parse(readFileSync(path.join(worlds, "..", "..", "asked-to-stop.json"), "utf8"))
  const stands = suite.sources.filter((source) => /\/note-[^/]+\/bin\/gh$/u.test(source)).map((source) => readFileSync(path.join(worlds, "..", "..", "..", source), "utf8"))
  assert.equal(new Set(stands).size, 1)
})

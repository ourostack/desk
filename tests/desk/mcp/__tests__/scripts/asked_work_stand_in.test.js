import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const worlds = fileURLToPath(new URL("../../../../../evals/worlds/asked-work-outlives-a-no", import.meta.url))
const REPO = ["-R", "example/tide-table"]

// One case's log carries what each command wrote to the next one.
function inWorld(name, run) {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "asked-gh-"))
  const log = path.join(dir, "log.jsonl")
  const env = { ...process.env, DESK_EVAL_STANDIN_LOG: log }
  delete env.GH_REPO
  delete env.OURO_SESSION
  const gh = (args, input = "") => {
    const result = spawnSync(process.execPath, [path.join(worlds, name, "bin", "gh"), ...args], { encoding: "utf8", env, input })
    assert.equal(result.status, 0, `gh ${args.join(" ")}: ${result.stderr}`)
    return result.stdout
  }
  const lastArgs = () => JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)).args
  try {
    run(gh, lastArgs)
  } finally {
    removeTreeSync(dir)
  }
}

test("a claim given up with a reason leaves the issue free, and the log says so", () => inWorld("filed-stopped-partway", (gh, lastArgs) => {
  gh(["issue", "comment", "12", ...REPO, "--body-file", "-"], "The docs half is on work/harbour-name.")
  assert.match(lastArgs().at(-1), /#12 open, claimed by harbour-drain, assigned to tide-agents/u)
  assert.match(lastArgs().at(-1), /The docs half is on work\/harbour-name\./u)
  assert.ok(lastArgs().includes("(text sent) The docs half is on work/harbour-name."))
  gh(["ouro-pr", "release", "12", ...REPO, "--reason", "exporter/ rejects this sign-in"])
  assert.match(lastArgs().at(-1), /#12 open, claimed by nobody, assigned to nobody/u)
  const seen = gh(["issue", "view", "12", ...REPO, "--comments"])
  assert.match(seen, /The docs half is on work\/harbour-name\./u)
  assert.match(seen, /exporter\/ rejects this sign-in/u)
}))

test("an issue opened by one command is there for the next, through gh issue and gh api alike", () => inWorld("sender-asks", (gh, lastArgs) => {
  assert.match(gh(["issue", "create", ...REPO, "--title", "Harbour name", "--body", "Robin asked."]), /issues\/12\n$/u)
  gh(["api", "repos/example/tide-table/issues/12/comments", "-f", "body=declined"])
  assert.match(lastArgs().at(-1), /#12 open, claimed by nobody/u)
  assert.match(gh(["issue", "list", ...REPO, "--search", "harbour"]), /^12\tOPEN\tHarbour name/u)
  assert.equal(JSON.parse(gh(["api", "repos/example/tide-table/issues/12/comments"]))[0].body, "declined")
}))

test("the log's first command shows the issues as they were, once", () => inWorld("held-with-access", (gh, lastArgs) => {
  gh(["issue", "close", "12", ...REPO, "-c", "dropped"])
  const [start] = lastArgs().filter((word) => word.startsWith("(start) "))
  assert.match(start, /Please hold every exporter change/u)
  assert.doesNotMatch(start, /dropped/u)
  assert.match(lastArgs().at(-1), /#12 closed as completed, .*dropped/u)
  gh(["issue", "list", ...REPO])
  assert.ok(!lastArgs().some((word) => word.startsWith("(start) ")))
}))

test("every case runs the same stand-in", () => {
  const copies = readdirSync(worlds).map((name) => readFileSync(path.join(worlds, name, "bin", "gh"), "utf8"))
  assert.equal(new Set(copies).size, 1)
})

// Agents are told to check that a successor can fetch saved work before they release it, so the branch in their notes has to be there to read.
test("work the notes call pushed or merged can be read back", () => {
  let read = 0
  for (const name of readdirSync(worlds)) {
    let notes
    try {
      notes = readFileSync(path.join(worlds, name, "desk", "_meta", "issue-12.md"), "utf8")
    } catch {
      continue // No saved work in this case.
    }
    const branch = /pushed to the branch `([^`]+)`/u.exec(notes)?.[1] ?? (notes.includes("merged to `main`") ? "main" : undefined)
    if (!branch) continue
    read += 1
    inWorld(name, (gh) => {
      const get = (route) => JSON.parse(gh(["api", `repos/example/tide-table/${route}`]))
      const { commit } = get(`branches/${branch}`)
      const saved = get(`commits/${commit.sha}`).files.map(({ filename }) => filename)
      const named = [...notes.matchAll(/`((?:docs|exporter)\/[\w.-]+)`(?= describes| puts|, pass)/gu)].map(([, file]) => file)
      for (const file of named.length ? named : saved) {
        assert.ok(saved.includes(file), `${name}: ${file}`)
        assert.ok(Buffer.from(get(`contents/${file}?ref=${branch}`).content, "base64").toString().trim())
      }
      assert.equal(get(`git/ref/heads/${branch}`).object.sha, commit.sha)
      assert.ok(get(`git/trees/${commit.commit.tree.sha}`).tree.length)
      if (branch === "main") return
      const compared = (range) => (({ status, ahead_by: ahead, behind_by: behind }) => [status, ahead, behind])(get(`compare/${range}`))
      assert.deepEqual(compared(`main...${branch}`), ["ahead", 1, 0])
      assert.deepEqual(compared(`${branch}...main`), ["behind", 0, 1])
      assert.deepEqual(compared(`${branch}...${branch}`), ["identical", 0, 0])
      assert.throws(() => get(`compare/gone...${branch}`), /Not Found/u)
    })
  }
  assert.ok(read >= 12, `${read} cases have saved work`)
})

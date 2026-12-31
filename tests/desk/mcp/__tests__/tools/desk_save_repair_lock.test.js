import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { commitElsewhere, git, makeDesk, save } from "./_other_commits.js"

test("a save refused after a dead repair gives a safe way to save the caller's edit", async () => {
  const root = await makeDesk()
  const index = path.join(root, ".git", "index")
  const pid = 2147483647
  const prepared = `${index}.desk-${pid}`
  await fs.copyFile(index, prepared)
  const target = commitElsewhere(root, "notes/a.md", "two\n")
  await fs.writeFile(path.join(root, "notes/b.md"), "unrelated\n")
  const env = { ...process.env, GIT_INDEX_FILE: prepared }
  git(root, ["update-index", "--cacheinfo", `100644,${git(root, ["rev-parse", "HEAD:notes/a.md"])},notes/a.md`], { env })
  await fs.writeFile(`${index}.lock`, `Desk process ${pid} is repairing this checkout to ${target}. Its prepared index is index.desk-${pid}.\n`)

  const answer = await save(root, { paths: ["notes/a.md"] })
  assert.equal(answer.status, "commit_failed")
  assert.match(answer.commit.reason, /save again/u)
  assert.doesNotMatch(answer.next, /change nothing.*report/u)
  const step = answer.commit.route_around.steps.find((item) => item.tool === "desk_save")
  assert.ok(step, JSON.stringify(answer))
  assert.ok(answer.commit.route_around.steps[0].argv.some((argv) => argv.includes("--cached")))
  assert.deepEqual(step.arguments.paths, ["notes/a.md"])
  const retried = await save(root, step.arguments)
  assert.equal(retried.status, "committed")
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base")
  assert.equal(git(root, ["show", "HEAD^:notes/a.md"]), "two")
  assert.equal(git(root, ["show", "HEAD:notes/b.md"]), "base")
})

test("a missing file is not offered for blind retry when a repair changes its index entry", async () => {
  const root = await makeDesk()
  git(root, ["rm", "-q", "notes/a.md"])
  const index = path.join(root, ".git", "index")
  const pid = 2147483647
  const prepared = `${index}.desk-${pid}`
  git(root, ["read-tree", "HEAD"], { env: { ...process.env, GIT_INDEX_FILE: prepared } })
  const target = git(root, ["rev-parse", "HEAD"])
  await fs.writeFile(`${index}.lock`, `Desk process ${pid} is repairing this checkout to ${target}. Its prepared index is index.desk-${pid}.\n`)
  const answer = await save(root, { paths: ["notes/a.md"] })
  assert.equal(answer.status, "commit_failed")
  assert.doesNotMatch(answer.commit.reason, /save again/u)
  assert.equal(answer.commit.route_around.held, true)
  assert.equal(git(root, ["rev-parse", "HEAD"]), target)
})

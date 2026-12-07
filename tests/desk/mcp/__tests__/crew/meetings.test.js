// Shared meetings: `crew.js meetings check` validates `_shared/meetings/` follows the uniform-depth
// `<series-or-bucket>/<YYYY-MM-DD>-<slug>/` layout with a `README.md` in each series or bucket,
// and names a concrete fix for every problem.

import "../_isolated_env.mjs"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { checkMeetings } from "../../../../../plugins/desk/mcp/src/crew/meetings.js"
import { main } from "../../../../../plugins/desk/mcp/scripts/crew.js"

const SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/crew.js", import.meta.url))

const VALID_MEETINGS = {
  "desks/alex/notes.md": "# Notes\n",
  "_shared/meetings/README.md": "# Team meetings\n",
  "_shared/meetings/.gitkeep": "",
  "_shared/meetings/weekly/README.md": "# Weekly sync\n",
  "_shared/meetings/weekly/coverage.md": "# Coverage\n",
  "_shared/meetings/weekly/source-index.json": "{}\n",
  "_shared/meetings/weekly/manifest.json": "{}\n",
  "_shared/meetings/weekly/.gitkeep": "",
  "_shared/meetings/weekly/2026-10-14-weekly-sync/README.md": "# 2026-10-14 Weekly sync\n",
  "_shared/meetings/weekly/2026-10-14-weekly-sync/prep/agenda.md": "# Agenda\n",
  "_shared/meetings/weekly/2026-10-07/README.md": "# Legacy bare-date occurrence\n",
  "_shared/meetings/learn-and-share/README.md": "# Learn and share\n",
  "_shared/meetings/learn-and-share/2026-11-02-mcp-walkthrough/README.md": "# MCP walkthrough\n",
  "_shared/meetings/ad-hoc/README.md": "# Ad-hoc meetings\n",
  "_shared/meetings/ad-hoc/2026-11-18-architecture-review/README.md": "# Architecture review\n",
  "_shared/meetings/customers/README.md": "# Customer meetings\n",
}

async function workspace(files) {
  const dir = await mkTempRoot("crew-meetings-")
  const init = spawnSync("git", ["init", "-q", "-b", "main", dir], { encoding: "utf8" })
  assert.equal(init.status, 0, init.stderr)
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content)
  }
  return dir
}

test("check passes on valid series, buckets, dated occurrences, legacy bare dates, and series metadata files", async () => {
  const clone = await workspace(VALID_MEETINGS)
  const result = checkMeetings({ repo: clone })
  assert.equal(result.state, "ok", result.message)
  assert.equal(result.code, "layout_ok")
  assert.deepEqual(result.problems, [])
  assert.match(result.message, /^Next: nothing to do/u)
})

test("check is a no-op when _shared/meetings/ does not exist", async () => {
  const clone = await workspace({ "desks/alex/notes.md": "# Notes\n" })
  const result = checkMeetings({ repo: clone })
  assert.equal(result.state, "ok")
  assert.equal(result.code, "layout_ok")
  assert.deepEqual(result.problems, [])
  assert.match(result.message, /no _shared\/meetings\/ folder/u)
})

test("check reports not_git for a folder outside Git or an empty repo path", async () => {
  const plain = await mkTempRoot("crew-meetings-plain-")
  for (const repo of [plain, "", undefined]) {
    const result = checkMeetings({ repo })
    assert.equal(result.state, "not_git")
    assert.equal(result.code, "not_git")
    assert.match(result.message, /^Run this from the workspace clone/u)
  }
})

test("check flags _shared/meetings when it is a file or symlink instead of a folder", async () => {
  const clone = await workspace({ "_shared/meetings": "not a folder\n" })
  const result = checkMeetings({ repo: clone })
  assert.equal(result.state, "problems")
  assert.equal(result.code, "layout_problems")
  assert.deepEqual(result.problems.map((p) => [p.kind, p.path]), [["not_a_directory", "_shared/meetings"]])
  assert.match(result.message, /^Fix 1 layout problem under _shared\/meetings\//u)

  const linked = await workspace({ "notes.md": "# Notes\n" })
  await fs.mkdir(path.join(linked, "_shared"), { recursive: true })
  await fs.symlink(path.join(linked, "notes.md"), path.join(linked, "_shared", "meetings"))
  const linkResult = checkMeetings({ repo: linked })
  assert.equal(linkResult.state, "problems")
  assert.equal(linkResult.problems[0].kind, "not_a_directory")
})

test("check flags stray loose files, flat dated folders, and non-kebab directories at _shared/meetings/ root", async () => {
  const clone = await workspace({
    "_shared/meetings/README.md": "# Meetings\n",
    "_shared/meetings/notes.md": "loose\n",
    "_shared/meetings/2026-10-14-kickoff/README.md": "# Flat dated meeting\n",
    "_shared/meetings/Weekly_Sync/README.md": "# Bad name\n",
  })
  const result = checkMeetings({ repo: clone })
  assert.equal(result.state, "problems")
  assert.equal(result.code, "layout_problems")
  assert.deepEqual(result.problems.map((p) => [p.kind, p.path]), [
    ["dated_folder_at_root", "_shared/meetings/2026-10-14-kickoff/"],
    ["invalid_series_name", "_shared/meetings/Weekly_Sync/"],
    ["loose_file", "_shared/meetings/notes.md"],
  ])
  assert.match(result.message, /^Fix 3 layout problems under _shared\/meetings\//u)
  assert.match(result.problems[0].fix, /_shared\/meetings\/ad-hoc\/2026-10-14-kickoff\//u)
  assert.match(result.problems[1].fix, /kebab-case/u)
  assert.match(result.problems[2].fix, /Move _shared\/meetings\/notes\.md/u)
})

test("check flags a series missing README.md, stray files inside a series, and undated or non-conforming occurrence folders", async () => {
  const clone = await workspace({
    "_shared/meetings/README.md": "# Meetings\n",
    "_shared/meetings/eng/2026-11-01-standup/README.md": "# Standup\n",
    "_shared/meetings/weekly/README.md": "# Weekly\n",
    "_shared/meetings/weekly/stray.md": "loose note\n",
    "_shared/meetings/weekly/prep/agenda.md": "# Undated folder\n",
    "_shared/meetings/weekly/2026-11-05-BadCase/README.md": "# Bad case\n",
  })
  const result = checkMeetings({ repo: clone })
  assert.equal(result.state, "problems")
  assert.deepEqual(result.problems.map((p) => [p.kind, p.path]), [
    ["series_missing_readme", "_shared/meetings/eng/"],
    ["invalid_occurrence_name", "_shared/meetings/weekly/2026-11-05-BadCase/"],
    ["invalid_occurrence_name", "_shared/meetings/weekly/prep/"],
    ["series_stray_file", "_shared/meetings/weekly/stray.md"],
  ])
  assert.match(result.problems[0].fix, /Add _shared\/meetings\/eng\/README\.md/u)
  assert.match(result.problems[1].fix, /Rename _shared\/meetings\/weekly\/2026-11-05-BadCase\//u)
  assert.match(result.problems[2].fix, /Rename _shared\/meetings\/weekly\/prep\//u)
  assert.match(result.problems[3].fix, /Move _shared\/meetings\/weekly\/stray\.md/u)
})

test("check rejects symlinks posing as README.md or files inside _shared/meetings/", async () => {
  const clone = await workspace({
    "notes.md": "# Notes\n",
    "_shared/meetings/weekly/2026-10-14-sync/README.md": "# Sync\n",
  })
  await fs.symlink(path.join(clone, "notes.md"), path.join(clone, "_shared/meetings/README.md"))
  await fs.symlink(path.join(clone, "notes.md"), path.join(clone, "_shared/meetings/weekly/README.md"))
  const result = checkMeetings({ repo: clone })
  assert.equal(result.state, "problems")
  assert.deepEqual(result.problems.map((p) => [p.kind, p.path]), [
    ["loose_file", "_shared/meetings/README.md"],
    ["series_missing_readme", "_shared/meetings/weekly/"],
    ["series_stray_file", "_shared/meetings/weekly/README.md"],
  ])
})

test("the command line: meetings check prints JSON, exits 1 on problems, 0 on ok, and 2 on usage errors", async () => {
  const clone = await workspace({
    "_shared/meetings/README.md": "# Meetings\n",
    "_shared/meetings/loose.md": "stray\n",
  })
  const run = async (argv) => {
    let out = ""
    let err = ""
    const code = await main({ argv: [...argv, "--repo", clone], cwd: "/elsewhere", write: (text) => { out += text }, stderr: { write: (text) => { err += text } } })
    return { code, err, result: out === "" ? null : JSON.parse(out) }
  }

  const failing = await run(["meetings", "check"])
  assert.equal(failing.code, 1)
  assert.equal(failing.result.state, "problems")
  assert.equal(failing.result.problems[0].kind, "loose_file")

  await fs.rm(path.join(clone, "_shared/meetings/loose.md"))
  const passing = await run(["meetings", "check"])
  assert.equal(passing.code, 0)
  assert.equal(passing.result.state, "ok")

  for (const argv of [["meetings"], ["meetings", "unknown"], ["meetings", "check", "--bogus"]]) {
    const usage = await run(argv)
    assert.equal(usage.code, 2, argv.join(" "))
    assert.match(usage.err, /^crew: .*Fix: /u)
  }
})

test("run as a script from the clone, meetings check reports layout problems and exits 1", async () => {
  const clone = await workspace({
    "_shared/meetings/README.md": "# Meetings\n",
    "_shared/meetings/weekly/undated/README.md": "# Undated\n",
  })
  const ran = spawnSync(process.execPath, [SCRIPT, "meetings", "check"], { cwd: clone, encoding: "utf8" })
  assert.equal(ran.status, 1)
  const parsed = JSON.parse(ran.stdout)
  assert.equal(parsed.state, "problems")
  assert.deepEqual(parsed.problems.map((p) => p.kind), ["series_missing_readme", "invalid_occurrence_name"])
})

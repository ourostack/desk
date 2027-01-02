import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"

// Back out two independent parts of landed changes, then put them back in either
// order. Use the actual files, including the unchanged lines between edits.
function replay(file, pair, first, second) {
  test(`${file}: ${pair} merge in either order`, async () => {
    const cwd = await mkTempRoot("desk-independent-edits-")
    const both = readFileSync(new URL(`../../../../../${file}`, import.meta.url), "utf8")
    const undo = (text, pattern) => {
      assert.equal([...text.matchAll(pattern)].length, 1, `Find one edit for ${pattern}`)
      return text.replace(pattern, "")
    }
    const left = undo(both, second)
    const right = undo(both, first)
    const base = undo(left, first)
    assert.equal(base, undo(right, second))
    for (const [name, text] of Object.entries({ base, left, right })) writeFileSync(`${cwd}/${name}`, text)
    for (const [a, b] of [["left", "right"], ["right", "left"]]) {
      const result = spawnSync("git", ["merge-file", "-p", a, "base", b], { cwd, encoding: "utf8", timeout: 10_000 })
      assert.ifError(result.error)
      assert.equal(result.status, 0, `${a} then ${b}: keep an unchanged line between the two rules. ${result.stderr}`)
      assert.equal(result.stdout, both)
    }
  })
}

const drains = "plugins/desk/mcp/src/runtime/drains.js"
replay(drains, "quiet handoffs and deferred reads (#4682, #4718)",
  /before\?\.quietHandoff \|\|\s+(?=refs\[key\])/gu, /left\.has\(issue\.number\) \|\|\s+(?=item\.baseline)/gu)
replay(drains, "publication holds and draft settlement (#4605, #4607)",
  /markLocalOnly,\s+/gu, /,\s+settleDraft(?=[,\s])/gu)
replay(drains, "worker naming and when to keep a claim (#4871, #4727)",
  /Make a new name for each start, and use that name for everything you write on that claim\./gu,
  /, unless it waits for something you follow up yourself: then keep the claim/gu)
replay("plugins/desk/docs/issue-drains.md", "empty repository cursor and comment order (#2547, #2581)",
  /; an empty repository seeds the cursor with the sync time/gu, / ordered by `UPDATED_AT DESC`, so edits to old comments on issues with more than 100 comments are still covered/gu)

const runner = "scripts/skill-evals-run.cjs"
replay(runner, "scratch workspace and evidence exports (#3676, #3674)",
  /cloneTemplate,\s+/gu, /boundedText,\s+copyRunnerScripts,\s+/gu)
replay(runner, "plugin selection and cleanup (#3489, #3490)",
  /pluginsRoot: options\.pluginsRoot \?\? root,\s+/gu, /,\s+cleanup: \[\]/gu)

const readme = "plugins/desk/mcp/README.md"
replay(readme, "replay retries and the file monitor (#3470, #3500)",
  /If a cherry-pick times out, .*?at the first timeout\./gu, / without waiting on the shared checkout’s file monitor/gu)
replay(readme, "failure reporting and unfinished status detail (#4691, #4519)",
  /^- \*\*Desk files its own failing calls\.\*\*.*\n/gmu, /One asked for with `detail: true`.*?gets the detail\./gu)
replay("docs/ci.md", "Windows verdict and shard count (#4591, #4622)",
  /On a pull request the required `Windows suite` job.*?on a dispatch\./gu, /`Quick checks` counts a pull request's Windows shards.*?\)\./gu)

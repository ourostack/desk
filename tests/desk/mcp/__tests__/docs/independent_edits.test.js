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
    const undo = (text, [pattern, before = ""]) => {
      const previous = text.replace(pattern, before)
      assert.ok(previous !== text, `No edit for ${pattern}`)
      return previous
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
  [/before\?\.quietHandoff \|\|\s+(?=refs\[key\])/gu],

  [/left\.has\(issue\.number\) \|\|\s+(?=item\.baseline)/gu])

replay(drains, "publication holds and draft settlement (#4605, #4607)",
  [/markLocalOnly,\s+/gu],

  [/,\s+settleDraft(?=[,\s])/gu])

for (const file of [drains, "tests/desk/mcp/__tests__/runtime/drains.test.js"]) {
  replay(file, "release name and when to keep a claim (#4871, #4727)",
    [/--as <that claim's name>,/gu, "--as ${claimAs},"],

    [/unless it waits for something you follow up yourself:/gu, "unless it waits for something you follow up yourself or a model provider refused the work on content grounds:"])
}

const guide = "plugins/desk/docs/issue-drains.md"
replay(guide, "empty repository cursor and comment order (#2547, #2581)",
  [/; an empty repository seeds the cursor with the sync time/gu],

  [/comments ordered by `UPDATED_AT DESC`, so edits to old comments on issues with more than 100 comments are still covered/gu, "newest 100 comments"])

replay(guide, "wait reminders and a worker's brief (#3805, #3819)",
  [/Give the worker's own reason\. On the next line put .*?at most once a day\./gu],

  [/^   - \*\*If a running worker says your brief .*\n\n?/gmu])

const runner = "scripts/skill-evals-run.cjs"
replay(runner, "scratch workspace and evidence exports (#3676, #3674)",
  [/cloneTemplate,\s+/gu],

  [/boundedText,\s+copyRunnerScripts,\s+/gu])

replay(runner, "world setup and peer evidence exports (#3383, #3389)",
  [/\s+seedWorld,\s+seedHome,\s+commitWorld,/gu],

  [/branchAndWorktreeEvidence,\s+/gu])

replay(runner, "plugin selection and cleanup (#3489, #3490)",
  [/pluginsRoot: options\.pluginsRoot \?\? root,\s+/gu],

  [/,\s+cleanup: \[\]/gu])

replay(runner, "reply printing and attempt limit (#3611, #4047)",
  [/,\s+printReplies: false/gu],

  [/oneAttempt: false,\s+/gu])

replay(runner, "concurrency and attempt timeout",
  [/concurrency: defaultConcurrency/gu, "concurrency: 10"],

  [/timeoutSeconds: null,/gu, "timeoutSeconds: 120,"])

replay(runner, "subject and judge timeouts",
  [/const subjectTimeoutSeconds = \d+;/gu, "const subjectTimeoutSeconds = 180;"],

  [/const judgeTimeoutSeconds = \d+;/gu, "const judgeTimeoutSeconds = 90;"])

const readme = "plugins/desk/mcp/README.md"
replay(readme, "replay retries and the file monitor (#3470, #3500)",
  [/If a cherry-pick times out,.*?at the first timeout\.(?:\n\n)?/gsu],

  [/ without waiting on the shared checkout’s file monitor/gu])

const incompletePaths = [/If Git can’t give Desk a complete path list .*?stays pending\.(?:\n\n)?/gu]

replay(readme, "file monitor and incomplete path list (#3500, #3543)",
  [/ without waiting on the shared checkout’s file monitor/gu],

  incompletePaths)

replay(readme, "retiring the path-list rule and changing a retry",
  incompletePaths,

  [/Desk replays the same commits once more/gu, "Desk retries the same commits"])

replay(readme, "failure reporting and unfinished status detail (#4691, #4519)",
  [/^- \*\*Desk files its own failing calls\.\*\*.*\n/gmu],

  [/One asked for with `detail: true`.*?gets the detail\./gu])

const ci = "docs/ci.md"
replay(ci, "Windows verdict and shard count (#4591, #4622)",
  [/On a pull request the required `Windows suite` job.*?on a dispatch\./gu],

  [/`Quick checks` counts a pull request's Windows shards.*?\)\./gu])

replay(ci, "standard-user cleanup and descendant validation (#2564, #2614)",
  [/`run-as-standard-user.ps1` now stops .*?during artifact upload[.;](?:\n\n)?/gu],

  [/validates Windows descendant lineage .*?on a live child\)/gsu, "kills discovered Windows descendants by PID"])

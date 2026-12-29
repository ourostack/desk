import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import * as path from "node:path"
import { commit, git, mkShared, write } from "./_sync_delivery.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"

function interrupt(desk, at) {
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url)
  const stopped = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process"
    import { catchUpBehind } from ${JSON.stringify(module.href)}
    catchUpBehind({ root: process.cwd(), spawnGit(cmd, args, opts) {
      if (${JSON.stringify(at)} === "update-ref" && args.includes("update-ref") && args.includes("-m")) process.exit(79)
      const result = spawnSync(cmd, args, opts)
      if (${JSON.stringify(at)} === "read-tree" && args.includes("read-tree") && args.includes("-u") && result.status === 0) process.exit(79)
      return result
    } })
  `], { cwd: desk, encoding: "utf8", timeout: 60_000 })
  assert.equal(stopped.status, 79, stopped.stderr)
}

for (const at of ["read-tree", "update-ref"]) for (const restored of [false, true]) {
  test(`#4249: ${restored ? "restored" : "untouched"} files after a blocked force-push (${at})`, async () => {
    const { desk, elsewhere } = await mkShared()
    await commit(elsewhere, "z.txt", "one\n", "original")
    await commit(elsewhere, "other.md", "old\n", "other")
    git(elsewhere, ["push", "-q"])
    git(desk, ["pull", "-q", "--ff-only"])
    await write(elsewhere, "z.txt", "two\n")
    await write(elsewhere, "new.md", "added\n")
    git(elsewhere, ["add", "-A"])
    git(elsewhere, ["commit", "-qm", "interrupted target"])
    git(elsewhere, ["push", "-q"])
    git(desk, ["fetch", "-q"])
    interrupt(desk, at)

    git(elsewhere, ["reset", "-q", "--hard", "HEAD~1"])
    await commit(elsewhere, "other.md", "incoming\n", "replacement")
    git(elsewhere, ["push", "-qf"])
    git(desk, ["fetch", "-q"])
    await write(desk, "other.md", "draft\n")
    const held = catchUpBehind({ root: desk })
    assert.deepEqual([held.state, held.reason, held.paths], ["behind", "local_changes", ["other.md"]])
    assert.ok(existsSync(path.join(desk, ".git", "index.desk-unfinished")))
    if (restored) {
      await write(desk, "z.txt", "one\n")
      rmSync(path.join(desk, "new.md"))
      await write(desk, "z.txt", "two\n")
      await write(desk, "new.md", "added\n")
    }
    assert.equal(catchUpBehind({ root: desk }).state, "behind")
    assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
    assert.equal(readFileSync(path.join(desk, "new.md"), "utf8"), "added\n")
    await write(desk, "other.md", "old\n")
    assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
    for (let n = 0; n < 2; n++) {
      assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), restored ? "two\n" : "one\n")
      assert.equal(existsSync(path.join(desk, "new.md")), restored)
      if (restored) assert.equal(readFileSync(path.join(desk, "new.md"), "utf8"), "added\n")
      if (n === 0) assert.equal(catchUpBehind({ root: desk }).state, "current")
    }
  })
}

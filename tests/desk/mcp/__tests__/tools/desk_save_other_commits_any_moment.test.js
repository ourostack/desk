// A commit made elsewhere is kept, whichever Git call of a save it lands after (#4310).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { removeTree } from "../_remove_tree.js"
import { THEIRS, git, stepSaying, saveWhile, save, FULL, inputOf, SEED, STRIDE, withTheirs } from "./_other_commits.js"

for (const [name, spec] of Object.entries(FULL)) {
  const skip = process.platform === "win32" && name.includes("pattern") ? "Windows has no such file names" : false
  for (const [what, other] of [["the same file", spec.file], ["another file", "notes/b.md"]]) {
    test(`a commit to ${what} landing after any one of the Git calls that save ${name} is kept`, { skip }, async () => {
      const files = process.platform === "win32" ? { "notes/a.md": "base\n", "notes/b.md": "base\n" } : SEED
      let places = 0
      for (let nth = 1; nth < 200; nth += STRIDE) {
        const { root, theirs, land } = await withTheirs(other, files)
        await spec.change(root)
        let landed = false
        const { answer, raced } = await saveWhile(nth, () => { landed = land() }, () => save(root, inputOf(spec)))
        if (!raced) break
        if (!landed) {
          assert.equal(git(root, ["log", "--format=%s"]), "ours\nseed", `after Git call ${nth}`)
          assert.equal(answer.status, "committed", `after Git call ${nth}`)
          break
        }
        places += 1
        const said = `after Git call ${nth}: ${JSON.stringify(answer)}`
        assert.equal(git(root, ["show", `HEAD:${other}`]), THEIRS.trim(), said)
        if (what === "another file") {
          assert.equal(answer.status, "committed", said)
          assert.equal(git(root, ["log", "--format=%s"]), "ours\ntheirs\nseed", said)
        } else {
          assert.equal(git(root, ["rev-parse", "HEAD"]), theirs, said)
          assert.equal(answer.status, "commit_failed", said)
          assert.match(answer.commit.reason, /another commit changed .* so nothing was committed/u, said)
          assert.match(answer.next, /another commit changed/u, said)
          assert.ok(stepSaying(answer.commit.route_around.steps, /desk_save call again/u), said)
        }
        await removeTree(root)
      }
      assert.ok(places > 2, `only ${places} places were tried`)
    })
  }
}

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { bare, commit, git, instantClock, mkShared, subjectsOnOrigin, logBacklog } from "./_sync_delivery.js"

for (const winner of ["same", "peer", "plain same", "plain peer", "policy", "lost reply"]) test(`the bare remote changes after advertisement: ${winner} (#3551)`, async t => {
  const { origin, desk, elsewhere } = await mkShared()
  const plain = winner.startsWith("plain ")
  // An equivalent ancestor outside the replay prevents a merge parent and selects the plain push path.
  if (plain) await commit(desk, "remote.md", "upstream\n", "already published")
  const entries = logBacklog(desk, 5)
  const tip = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(elsewhere, "remote.md", "upstream\n", "advance")
  git(elsewhere, ["push", "-q", "origin", "main"])
  let fetches = 0
  const reports = []
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) fetches++
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    const refspec = args.at(-1)
    if (reports.length < 2) {
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "unrelated"])
      git(elsewhere, ["push", "-q", "origin", "main"])
      // Unknown upstream tip first, then a known tip that isn't an ancestor.
      if (reports.length === 1) git(desk, ["fetch", "-q", elsewhere, "main"])
    } else if (reports.length === 2) {
      if (winner === "policy") {
        mkdirSync(path.join(origin, "hooks"), { recursive: true })
        writeFileSync(path.join(origin, "hooks", "pre-receive"), "#!/bin/sh\necho '[remote rejected] (incorrect old value provided)' >&2\nexit 1\n", { mode: 0o755 })
      } else {
        const expected = bare(origin, ["rev-parse", "main"]).trim()
        if (winner.endsWith("peer")) {
          git(elsewhere, ["fetch", "-q", desk, "main"])
          git(elsewhere, ["merge", "-q", "--no-ff", "-m", "peer prefix", `${tip}~3`])
          git(elsewhere, ["push", "-q", "origin", "HEAD:refs/heads/winner"])
        } else bare(origin, ["fetch", "-q", desk, `${refspec.split(":")[0]}:refs/heads/winner`])
        // pre-push runs after the server advertises its tip but before it updates the ref.
        mkdirSync(path.join(desk, ".git", "hooks"), { recursive: true })
        writeFileSync(path.join(desk, ".git", "hooks", "pre-push"), `#!/bin/sh
read src candidate dst old
if test "$old" = "${expected}"; then
  git --git-dir="$2" update-ref "$dst" refs/heads/winner "$old"
fi
`, { mode: 0o755 })
      }
    }
    const result = spawnSync(cmd, args, opts)
    const report = plain ? result.stderr.split("\n").find(line => line.startsWith(" ! [")) :
      result.stdout.split("\n").find(line => line.startsWith(`!\t${refspec}\t`))?.split("\t")[2]
    const lock = /cannot lock ref 'refs\/heads\/main': is at ([0-9a-f]+) but expected [0-9a-f]+/u.exec(result.stderr)
    reports.push({ status: result.status, fetches, porcelain: args.includes("--porcelain"), moved: !!lock, same: lock?.[1] === refspec.split(":")[0],
      reason: ["fetch first", "non-fast-forward", "failed to update ref", "incorrect old value provided", "pre-receive hook declined"].find(reason => report?.endsWith(`(${reason})`)) })
    if (winner === "lost reply" && reports.length === 3) return { ...result, status: 128, stderr: "fatal: Could not read from remote repository.\n" }
    return result
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, retryDelaysMs: [], fileProblem: e => assert.fail(e.reason) })
  t.diagnostic(JSON.stringify({ winner, reports, fetches, outcome }))
  assert.deepEqual(reports.slice(0, 2).map(r => r.reason), ["fetch first", "non-fast-forward"])
  if (winner === "policy" || winner === "lost reply") {
    assert.equal(fetches, 3)
    assert.equal(outcome.result, "blocked")
    assert.equal(outcome.reason, winner === "policy" ? "push_rejected" : "unreachable")
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), tip)
    return
  }
  assert.equal(reports[2].moved, true)
  assert.equal(reports[2].same, winner.endsWith("same"))
  assert.equal(reports[2].porcelain, !plain)
  assert.equal(reports[3]?.fetches, 4, "fetch before retrying, not a local-hook retry from the candidate")
  assert.ok(fetches > 3)
  assert.deepEqual(outcome, { result: "ok" })
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
  assert.deepEqual(subjectsOnOrigin(origin).filter(s => s.startsWith("entry ")).reverse(), entries)
})

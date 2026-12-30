import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { CIT_SHAPED, fakeGh, git, noWait, pushFromElsewhere, secondClone, startedTeamRepo, teamRepo } from "./_fixtures.js"
import { joinWorkspace, startWorkspace } from "../../../../../plugins/desk/mcp/src/crew/workspace.js"

const file = "private/note.txt"
const incoming = "incoming\n"
const now = () => 1767225600000
const tooling = { repo: "acme/team-tooling" }

function ignored(repo, text) {
  writeFileSync(path.join(repo.clone, ".git", "info", "exclude"), "private/\n")
  mkdirSync(path.join(repo.clone, "private"), { recursive: true })
  writeFileSync(path.join(repo.clone, file), text)
}

function pushIncoming(other) {
  mkdirSync(path.join(other, "private"), { recursive: true })
  writeFileSync(path.join(other, file), incoming)
  git(other, ["add", file])
  git(other, ["commit", "-qm", "incoming"])
  git(other, ["push", "-q", "origin", "main"])
}

for (const place of ["prepare", "merged", "push retry", "rebuild"]) {
  for (const same of [false, true]) {
    test(`${place}: ${same ? "identical" : "different"} ignored file in an ignored folder`, async () => {
      const repo = place === "push retry" ? await startedTeamRepo() : await teamRepo(CIT_SHAPED)
      const other = await secondClone(repo)
      ignored(repo, same ? incoming : "personal\n")
      const fake = fakeGh(repo.bare)
      let raced = false
      let commit
      const spawnGit = (cmd, args, options) => {
        if (place === "push retry" && !raced && args.includes("push") && args.includes("HEAD:refs/heads/main")) {
          raced = true
          commit = git(repo.clone, ["rev-parse", "HEAD"])
          pushIncoming(other)
        }
        return repo.spawnGit(cmd, args, options)
      }
      const gh = async (args, options) => {
        if (place === "rebuild" && args[0] === "pr" && args[1] === "merge" && !raced) {
          raced = true
          commit = git(repo.clone, ["rev-parse", "HEAD"])
          pushIncoming(other)
          return { code: 1, stdout: "", stderr: "behind" }
        }
        if (place === "rebuild" && args[0] === "pr" && args[1] === "view" && raced === true) {
          raced = "reported"
          return { code: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: "CONFLICTING", mergeStateStatus: "BEHIND" }) }
        }
        const answer = await fake.gh(args, options)
        if (place === "merged" && args[0] === "pr" && args[1] === "merge" && answer.code === 0 && !raced) {
          raced = true
          git(other, ["pull", "-q", "--ff-only"])
          pushIncoming(other)
        }
        return answer
      }
      if (place === "prepare") await pushFromElsewhere(repo, { [file]: incoming })
      const run = () => place === "push retry"
        ? joinWorkspace({ repo: repo.clone, spawnGit, gh, identity: "newbie_example", alias: "newbie", wait: noWait, now, apply: true })
        : startWorkspace({ repo: repo.clone, spawnGit, gh, wait: noWait, now, apply: true, tooling })
      const result = await run()
      if (same) {
        assert.ok(["published", "joined"].includes(result.state), result.message)
      } else {
        assert.match(`${result.message} ${result.reason ?? ""}`, /private\/note\.txt/u)
        assert.equal(readFileSync(path.join(repo.clone, file), "utf8"), "personal\n")
        if (commit) {
          const reachable = spawnSync("git", ["-C", repo.clone, "branch", "--contains", commit], { encoding: "utf8" })
          assert.match(reachable.stdout, /\S/u, "the local commit remains on a branch")
        }
        rmSync(path.join(repo.clone, file))
        const again = await run()
        assert.ok(["published", "joined", "already_crew"].includes(again.state), again.message)
      }
    })
  }
}

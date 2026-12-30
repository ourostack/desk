import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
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

for (const place of ["prepare", "merged", "merged desk", "push retry", "rebuild"]) {
  for (const same of [false, true]) {
    test(`${place}: ${same ? "identical" : "different"} ignored file in an ignored folder`, async () => {
      const repo = ["push retry", "merged desk"].includes(place) ? await startedTeamRepo() : await teamRepo(CIT_SHAPED)
      if (place === "merged desk") {
        await pushFromElsewhere(repo, { ".desk/publication.json": "{\"mode\":\"pull-request\"}\n" })
        git(repo.clone, ["fetch", "-q", repo.bare, "main"])
        git(repo.clone, ["merge", "-q", "--ff-only", "FETCH_HEAD"])
      }
      const other = await secondClone(repo)
      ignored(repo, same ? incoming : "personal\n")
      const before = git(repo.clone, ["rev-parse", "HEAD"])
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
        if (["merged", "merged desk"].includes(place) && args[0] === "pr" && args[1] === "merge" && !raced) {
          commit = git(repo.clone, ["rev-parse", "HEAD"])
        }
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
        if (["merged", "merged desk"].includes(place) && args[0] === "pr" && args[1] === "merge" && answer.code === 0 && !raced) {
          raced = true
          if (place === "merged desk") {
            const tree = git(repo.bare, ["rev-parse", "main^{tree}"])
            const parent = git(repo.bare, ["rev-parse", "main^"])
            const merged = git(repo.bare, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit-tree", tree, "-p", parent, "-m", args[args.indexOf("--subject") + 1], "-m", args[args.indexOf("--body") + 1]])
            git(repo.bare, ["update-ref", "refs/heads/main", merged])
          }
          git(other, ["pull", "-q", "--ff-only"])
          pushIncoming(other)
        }
        return answer
      }
      if (place === "prepare") await pushFromElsewhere(repo, { [file]: incoming })
      const run = () => ["push retry", "merged desk"].includes(place)
        ? joinWorkspace({ repo: repo.clone, spawnGit, gh, identity: "newbie_example", alias: "newbie", wait: noWait, now, apply: true })
        : startWorkspace({ repo: repo.clone, spawnGit, gh, wait: noWait, now, apply: true, tooling })
      const result = await run()
      if (same) {
        assert.ok(["published", "joined"].includes(result.state), result.message)
      } else {
        assert.match(`${result.message} ${result.reason ?? ""}`, /private\/note\.txt/u)
        assert.equal(readFileSync(path.join(repo.clone, file), "utf8"), "personal\n")
        if (place === "merged") {
          assert.equal(result.state, "published")
          assert.equal(result.confirmed, false)
          assert.match(result.message, /GitHub merged/u)
        }
        if (place === "merged desk") {
          assert.equal(result.state, "failed")
          assert.match(result.message, /GitHub merged/u)
          assert.match(result.message, /add the roster row/u)
        }
        if (["merged", "merged desk"].includes(place)) {
          assert.ok(commit, "the pull request commit was captured")
          assert.equal(git(repo.clone, ["rev-parse", `refs/heads/${result.branch}`]), commit)
          assert.ok(result.message.includes(result.branch))
        }
        if (commit) {
          const reachable = spawnSync("git", ["-C", repo.clone, "branch", "--contains", commit], { encoding: "utf8" })
          assert.match(reachable.stdout, /\S/u, "the local commit remains on a branch")
        }
        assert.match(git(repo.clone, ["branch", "--contains", before]), /\S/u)
        const saved = path.join(repo.base, "saved-note.txt")
        renameSync(path.join(repo.clone, file), saved)
        const again = await run()
        assert.ok(["published", "joined", "already_crew"].includes(again.state), again.message)
        assert.equal(readFileSync(path.join(repo.clone, file), "utf8"), incoming)
        assert.equal(readFileSync(saved, "utf8"), "personal\n")
        if (commit) assert.match(git(repo.clone, ["branch", "--contains", commit]), /crew\//u)
        if (["merged", "merged desk"].includes(place)) assert.equal(git(repo.clone, ["rev-parse", `refs/heads/${result.branch}`]), commit)
        assert.match(git(repo.clone, ["branch", "--contains", before]), /\S/u)
      }
    })
  }

}

test("a checkout that cannot be checked stops before moving", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  await pushFromElsewhere(repo, { [file]: incoming })
  const before = git(repo.clone, ["rev-parse", "HEAD"])
  const spawnGit = (cmd, args, options) => args.includes("diff-tree")
    ? { status: 1, stdout: "", stderr: "unavailable" }
    : repo.spawnGit(cmd, args, options)
  const result = await startWorkspace({ repo: repo.clone, spawnGit, gh: fakeGh(repo.bare).gh, wait: noWait, now, apply: true, tooling })
  assert.match(result.message, /could not check/u)
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), before)
})

test("if a safety branch cannot be created the local commit remains at HEAD", async () => {
  const repo = await startedTeamRepo()
  const other = await secondClone(repo)
  ignored(repo, "personal\n")
  let commit
  const spawnGit = (cmd, args, options) => {
    if (!commit && args.includes("push") && args.includes("HEAD:refs/heads/main")) {
      commit = git(repo.clone, ["rev-parse", "HEAD"])
      pushIncoming(other)
    }
    if (args.includes("branch") && args.some((arg) => arg.startsWith("crew/saved-"))) return { status: 1, stdout: "", stderr: "cannot create branch" }
    return repo.spawnGit(cmd, args, options)
  }
  const result = await joinWorkspace({ repo: repo.clone, spawnGit, gh: fakeGh(repo.bare).gh, identity: "newbie_example", alias: "newbie", wait: noWait, now, apply: true })
  assert.match(result.message, /private\/note\.txt/u)
  assert.match(result.message, /remains at HEAD/u)
  assert.match(result.message, /cannot create branch/u)
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), commit)
  assert.equal(readFileSync(path.join(repo.clone, file), "utf8"), "personal\n")
})

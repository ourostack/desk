// A commit made in the same checkout can replace the caller's text on disk; the answer always says so (#4310).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync } from "node:fs"
import { THEIRS, realSpawn, git, commitElsewhere, commitHere, stepSaying, saveWhile, save, FULL, STRIDE, deskHolding, runStep, TWO, names } from "./_other_commits.js"

for (const [name, input] of [["`paths`", { paths: ["notes/a.md"] }], ["`files`", { files: FULL["`files`"].files }], ["a tidy", { paths: ["notes/a.md"], tidy: true }], ["a tidy of two files", { paths: ["notes/a.md", "notes/b.md"], tidy: true }]]) {
  for (const [what, act] of [["deletes", (root) => commitHere(root, ["rm", "-q", "-f", "notes/a.md"])], ["replaces", (root) => { writeFileSync(path.join(root, "notes/a.md"), THEIRS); return commitHere(root, ["add", "notes/a.md"]) }]]) {
    test(`${name} whose file another session here ${what} is told so whenever its text is lost`, async () => {
      for (let nth = 1; nth < 80; nth += STRIDE) {
        const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
        await fs.writeFile(path.join(root, "notes/a.md"), "base\nour line\n")
        if (input.paths?.includes("notes/b.md")) await fs.writeFile(path.join(root, "notes/b.md"), "base\nour b\n")
        let landed = false
        const { answer, raced } = await saveWhile(nth, () => {
          if (git(root, ["log", "--format=%s"]) !== "seed") return
          landed = act(root)
        }, () => save(root, input)).catch((error) => ({ answer: { thrown: String(error.message) }, raced: true }))
        if (!raced || !landed) break
        const disk = await fs.readFile(path.join(root, "notes/a.md"), "utf8").catch(() => "")
        const head = realSpawn("git", ["-C", root, "log", "-p", "--format=%s", "--", "notes/a.md"], { encoding: "utf8" }).stdout
        // Before Desk has read HEAD it can't know that another commit did this.
        if (nth <= 2 || disk.includes("our line") || head.includes("our line")) continue
        assert.match(JSON.stringify([answer.desk_note, answer.commit?.reason]), /nother commit changed [^"]*notes\/a\.md/u, `after Git call ${nth}: ${JSON.stringify(answer)}`)
      }
    })
  }
}

for (const [name, input] of [["`paths`", TWO], ["a tidy", { ...TWO, tidy: true }], ["a folder", { paths: ["notes"] }], ["`files` and `paths`", { paths: ["notes/a.md"], files: [{ path: "notes/b.md", content: "base\nour b\n" }] }]]) {
  for (const [what, act] of [["deletes", ["rm", "-q", "-f", "notes/a.md"]], ["replaces", ["add", "notes/a.md"]]]) {
    test(`${name} stopped by one file still names the one another session here ${what}, and its steps keep the caller's text`, async () => {
      for (let nth = 1; nth < 80; nth += STRIDE) {
        const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
        await fs.writeFile(path.join(root, "notes/a.md"), "base\nour line\n")
        await fs.writeFile(path.join(root, "notes/b.md"), "base\nour b\n")
        git(root, ["add", "notes/b.md"])
        let landed = false
        const { answer, raced } = await saveWhile(nth, () => {
          if (git(root, ["log", "--format=%s"]) !== "seed") return
          if (what === "replaces") writeFileSync(path.join(root, "notes/a.md"), THEIRS)
          landed = [act, ["commit", "-q", "-m", "theirs", "--", "notes/a.md"]].every((args) => realSpawn("git", ["-C", root, ...args]).status === 0)
          if (landed) commitElsewhere(root, "notes/b.md", THEIRS)
        }, () => save(root, input))
        if (!raced || !landed) break
        const said = `after Git call ${nth}: ${JSON.stringify(answer)}`
        const disk = await fs.readFile(path.join(root, "notes/a.md"), "utf8").catch(() => "")
        const head = git(root, ["log", "-p", "--format=%s", "--", "notes/a.md"])
        if (nth > 2 && !disk.includes("our line") && !head.includes("our line")) assert.match(JSON.stringify([answer.desk_note, answer.commit?.reason]), /nother commit changed [^"]*notes\/a\.md/u, said)
        const first = stepSaying(answer.commit?.route_around?.steps ?? [], /run this first/u)
        if (first) runStep(root, first)
        assert.match(await fs.readFile(path.join(root, "notes/b.md"), "utf8"), /our b/u, said)
      }
    })
  }
}

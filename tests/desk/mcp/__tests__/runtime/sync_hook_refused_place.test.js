// Settings, tools and remotes found by where the desk is, when Desk asks a refusing hook somewhere else (#4247).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { commit, git, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { hookOn, counting, work, status, show, bad, good, upstreamMoves, BEHIND, REFUSE_BAD, put, decides, settingsFor } from "./_hook_refused.js"

test("a behind refusal cannot vouch for a check skipped outside the private copies", async () => {
  const outside = (desk, body) => {
    const tools = path.join(path.dirname(desk), "outside-tools")
    mkdirSync(tools)
    writeFileSync(path.join(tools, "check"), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  }
  const check = "[ -x ../outside-tools/check ] || exit 0\nexec ../outside-tools/check"
  for (const [label, body, prepare] of [
    ["a refused save", `${BEHIND}\n${check}`, (desk) => outside(desk, "exit 1")],
    ["the same tree with different history", `git merge-base --is-ancestor '@{u}' HEAD || exit 1\n${check}`, (desk) => outside(desk, "exit 1")],
    ["an ambiguous refusal", BEHIND, () => {}],
    ["an accepted save", check, (desk) => outside(desk, REFUSE_BAD)],
  ]) {
    const { origin, desk: original, elsewhere } = await mkShared()
    const desk = path.join(await mkTempRoot("desk-outside-"), "desk")
    renameSync(original, desk)
    if (label === "the same tree with different history") {
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "remote history"])
      git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
    } else await upstreamMoves(elsewhere, "notes/remote.md")
    await prepare(desk)
    await (label === "an accepted save" ? good : bad)(desk)
    await hookOn(desk, body)
    const before = git(desk, ["rev-parse", "HEAD"])
    await work(desk)
    await work(desk)
    assert.equal(subjectsOnOrigin(origin).includes("mine"), label === "an accepted save", label)
    if (label === "an accepted save") continue
    assert.equal(status(desk).reason, "hook_refused", label)
    assert.equal(git(desk, ["rev-parse", "HEAD"]), before, label)
    assert.match(await show(desk), /pre-push hook refused/u, label)
  }
})

test("a setting or tool found by where the desk is still decides about the saves", async () => {
  const ownHooks = (desk) => {
    renameSync(path.join(desk, ".git", "hooks"), path.join(desk, ".git", "own-hooks"))
    settingsFor(desk, "[core]\n\thooksPath = .git/own-hooks\n")
    put(desk, ".git/hooks/pre-push", "#!/bin/sh\nexit 0\n")
  }
  const beside = (desk) => {
    const dir = `${desk}-checks`
    mkdirSync(dir)
    writeFileSync(path.join(dir, "run"), `#!/bin/sh\n${REFUSE_BAD}\n`, { mode: 0o755 })
    return dir
  }
  for (const [label, body, prepare] of [
    ["a hook set for this folder", REFUSE_BAD, ownHooks],
    ["a check set for this folder", `[ "$(git config --bool desk.check)" = true ] || exit 0\n${REFUSE_BAD}`, (desk) => settingsFor(desk, "[desk]\n\tcheck\n")],
    ["a check with several values", `[ "$(git config --get-all desk.check | tr '\\n' ,)" = one,two, ] || exit 0\n${REFUSE_BAD}`, (desk) => {
      git(desk, ["config", "desk.check", "one"])
      settingsFor(desk, "[desk]\n\tcheck = two\n")
    }],
    ["settings by a relative path", `[ "$(git config desk.check)" = true ] || exit 0\n${REFUSE_BAD}`, (desk) => {
      writeFileSync(`${desk}-relative`, "[desk]\n\tcheck = true\n")
      git(desk, ["config", "include.path", `../../${path.basename(desk)}-relative`])
    }],
  ]) for (const behind of prepare === ownHooks ? [true, false] : [true]) await decides({ label, body, prepare, behind })
  let dir
  await decides({
    label: "a tool beside the desk", behind: false, prepare: (desk) => { dir = beside(desk) },
    body: "top=$(basename \"$PWD\")\n[ -x \"../$top-checks/run\" ] || exit 0\nexec \"../$top-checks/run\"",
  })
  assert.ok(existsSync(dir))
})

test("of settings from several files, the one that counts in the checkout counts in the copy", async () => {
  await decides({
    label: "settings", behind: true,
    prepare: (desk) => {
      settingsFor(desk, "[check]\n\tmode = first\n")
      writeFileSync(`${desk}-second`, "[check]\n\tmode = second\n")
      git(desk, ["config", "include.path", `${desk}-second`.replaceAll("\\", "/")])
    },
    body: `[ "$(git config check.mode)" = second ] || exit 1\n${REFUSE_BAD}`,
  })
})

test("a check that is skipped in the copy holds the saves when it is what refused them beside an unsaved edit", async () => {
  const { origin, desk } = await mkShared()
  await bad(desk)
  mkdirSync(`${desk}-checks`)
  writeFileSync(path.join(`${desk}-checks`, "run"), `#!/bin/sh\n${REFUSE_BAD}\n`, { mode: 0o755 })
  await hookOn(desk, "[ -x \"../$(basename \"$PWD\")-checks/run\" ] || exit 0\nexec \"../$(basename \"$PWD\")-checks/run\"")
  writeFileSync(path.join(desk, "notes", "shared.md"), "being written\n")
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  assert.equal(subjectsOnOrigin(origin).includes("mine"), false)
  const again = counting()
  await work(desk, { spawnGit: again.spawnGit })
  assert.equal(again.seen.pushes, 0)
})

test("a remote whose address depends on where the desk is can be reached from the copy", async () => {
  for (const [label, prepare] of [
    ["rewritten for this folder", (desk, { origin }) => {
      settingsFor(desk, `[url "${origin.replaceAll("\\", "/")}"]\n\tinsteadOf = desk-remote:x\n`)
      git(desk, ["remote", "set-url", "origin", "desk-remote:x"])
    }],
    ["relative", (desk, { origin }) => git(desk, ["remote", "set-url", "origin", path.relative(realpathSync(desk), realpathSync(origin)).replaceAll("\\", "/")])],
  ]) for (const behind of [true, false]) await decides({ label, prepare, body: REFUSE_BAD, behind })
})

test("a tracked tool put back by hand outside a sparse checkout decides about the saves", async () => {
  const tool = `#!/bin/sh\n${REFUSE_BAD}\n`
  const prepare = async (desk) => {
    git(desk, ["sparse-checkout", "set", "--no-cone", "/*", "!/checks/"])
    assert.equal(existsSync(path.join(desk, "checks", "run")), false)
    put(desk, "checks/run", tool)
  }
  for (const [behind, save] of [[false, bad], [true, bad], [true, good]]) {
    const { origin, desk, elsewhere } = await mkShared()
    put(desk, "checks/run", tool)
    git(desk, ["add", "checks/run"])
    git(desk, ["commit", "-q", "-m", "a tool"])
    git(desk, ["push", "-q", "origin", "HEAD:main"])
    git(elsewhere, ["pull", "-q", "--ff-only", "origin", "main"])
    if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
    await prepare(desk)
    await hookOn(desk, `[ -x checks/run ] || exit 0\n${behind ? BEHIND : ":"}\nexec checks/run`)
    await save(desk)
    await work(desk)
    assert.equal(subjectsOnOrigin(origin).includes("mine"), save === good && !behind)
    if (save === bad || behind) assert.equal(status(desk).reason, "hook_refused")
  }
})

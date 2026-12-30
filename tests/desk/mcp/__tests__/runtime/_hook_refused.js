// What the tests of a pre-push hook that refuses Desk's saves share.

import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { commit, git, instantClock, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { readSyncStatus, runPushWorker, runSyncPushCli } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

export const SECRET = "printed-by-the-hook"

// The hook records each run outside the checkout, so a test can count pushes the way the hook's owner would.
export async function hookOn(desk, body) {
  const ran = path.join(await mkTempRoot("desk-hook-runs-"), "ran")
  const write = (next) => writeFileSync(path.join(desk, ".git", "hooks", "pre-push"), `#!/bin/sh\necho ran >> '${ran}'\n${next}\n`, { mode: 0o755 })
  write(body)
  return { write, runs: () => existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n").length : 0 }
}

export const gitRunsConfiguredHooks = () => {
  const [major, minor] = spawnSync("git", ["--version"], { encoding: "utf8" }).stdout.match(/\d+/gu).map(Number)
  return major > 2 || (major === 2 && minor >= 54)
}

export const toolIn = (desk, body) => {
  mkdirSync(path.join(desk, ".tools"), { recursive: true })
  writeFileSync(path.join(desk, ".tools", "check"), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
}

export const REFUSE = `echo 'fatal: unable to access: Connection timed out ${SECRET}' >&2\nexit 1`

export function counting() {
  const seen = { picks: 0, pushes: 0 }
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("cherry-pick")) seen.picks += 1
    if (args.includes("push")) seen.pushes += 1
    return spawnSync(cmd, args, opts)
  }
  return { seen, spawnGit }
}

export const work = (desk, options = {}) => runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => {}, debounceMs: 0, ...options })
export const status = (desk) => readSyncStatus({ root: desk, env: process.env })

export const show = async (desk) => {
  const said = []
  const io = { stdout: { write: (text) => said.push(text) }, stderr: { write: (text) => said.push(text) } }
  await runSyncPushCli({ argv: ["--root", desk, "--show-refusal"], env: process.env, io })
  return said.join("")
}

export async function upstreamMoves(elsewhere, name) {
  await commit(elsewhere, name, "elsewhere\n", `elsewhere: ${name}`)
  git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
}

// Gives private-copy tests an unsaved deletion to isolate, without a history change that could hide a skipped check.
export async function unsavedRemote(desk, elsewhere, name) {
  await upstreamMoves(elsewhere, name)
  git(desk, ["pull", "-q", "--ff-only", "origin", "main"])
  rmSync(path.join(desk, name))
}

export const GUARDED = {
  "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- more\n",
  "desks/alice/track-a/t1/page.html": "<html></html>\n",
}
// Refuses the page by name in the guard's own format, and leaves everything else to `rest`.
export const namingHook = (rest) => `while read -r _ sha _ base; do
  if git diff --name-only "$base" "$sha" | grep -q 'page.html$'; then
    echo 'publication-guard: admission: refused' >&2
    echo '::error file=desks/alice/track-a/t1/page.html::no pages here' >&2
    exit 1
  fi
done
${rest}`

export const BEHIND = "[ -f notes/remote.md ] || exit 1"
export const bad = (desk) => commit(desk, "tasks/mine.md", "BAD\n", "mine")
export const good = (desk) => commit(desk, "tasks/mine.md", "mine\n", "mine")
export const REFUSE_BAD = "! grep -q BAD tasks/mine.md"
export const put = (desk, name, text, mode = 0o755) => {
  mkdirSync(path.dirname(path.join(desk, name)), { recursive: true })
  writeFileSync(path.join(desk, name), text, { mode })
}

// Two workers, one after the other. A good save lands unless the hook also refuses the behind checkout: that refusal cannot prove the
// copies ran every check. Refused saves stay, named as the hook's refusal, and are left alone the second time.
export async function decides({ label, prepare, body, behind }) {
  for (const save of [good, bad]) {
    const made = await mkShared()
    const { origin, desk, elsewhere } = made
    if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
    await hookOn(desk, behind ? `${BEHIND}\n${body}` : body)
    await prepare(desk, made)
    await save(desk)
    const which = `${label}, ${behind ? "behind" : "not behind"}, ${save.name}`
    await work(desk)
    assert.equal(subjectsOnOrigin(origin).includes("mine"), save === good && !behind, which)
    if (save === good && !behind) continue
    assert.equal(status(desk).reason, "hook_refused", which)
    const again = counting()
    await work(desk, { spawnGit: again.spawnGit })
    assert.equal(again.seen.pushes, 0, which)
    assert.equal(status(desk).reason, "hook_refused", which)
  }
}

export const settingsFor = (desk, text) => {
  const file = path.join(path.dirname(realpathSync(desk)), `${path.basename(desk)}-settings`)
  writeFileSync(file, text)
  git(desk, ["config", `includeIf.gitdir:${realpathSync(desk).replaceAll("\\", "/")}/.path`, file.replaceAll("\\", "/")])
}

// A hook refuses a half-finished edit, and `stop` says which of Desk's Git commands fail. The save must stay until they work again.
export async function staysUntilRebuilt(cases) {
  for (const [label, stop, reason] of cases) {
    const { origin, desk } = await mkShared()
    await good(desk)
    const stops = stop(desk)
    mkdirSync(path.join(desk, "notes"), { recursive: true })
    writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    await hookOn(desk, "grep -q half-written notes/shared.md && exit 1\nexit 0")
    const spawnGit = (cmd, args, opts) => {
      const stopped = stops(args, desk)
      if (typeof stopped === "object") return stopped
      return stopped ? { status: 128, stdout: "", stderr: "fatal: unable to access 'x': Could not resolve host: x\n" } : spawnSync(cmd, args, opts)
    }
    await work(desk, { spawnGit })
    assert.equal(status(desk).reason, reason, label)
    assert.equal(subjectsOnOrigin(origin).includes("mine"), false, label)
    await work(desk, { retryRefused: true })
    assert.ok(subjectsOnOrigin(origin).includes("mine"), label)
  }
}

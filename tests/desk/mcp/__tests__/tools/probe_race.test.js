import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { renameTrack } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { mkTempDeskRoot } from "./_helpers.js"
const TRACK = "---\nschema_version: 1\ntitle: Track\nstatus: active\n---\n\n# Track\n\n## Tasks\n"
const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: doing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Existing work\n"
function run(root, args, extra = {}) {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", ...extra })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}
for (const kind of ["draft", "commit"]) test(`race: ${kind} lands after the check`, async (t) => {
  const root = path.join(await mkTempDeskRoot(), "desk")
  mkdirSync(path.join(root, "track/existing"), { recursive: true })
  writeFileSync(path.join(root, "track/track.md"), TRACK)
  writeFileSync(path.join(root, "track/existing/task.md"), CARD)
  const log = path.join(root, "track/existing/log.md")
  writeFileSync(log, "# Log\n\nseed\n")
  run(root, ["init", "-q", "-b", "main"])
  run(root, ["config", "user.email", "t@example.com"]); run(root, ["config", "user.name", "T"])
  run(root, ["add", "."]); run(root, ["commit", "-qm", "start"])
  let done = false
  const spawnGit = (command, args, options) => {
    if (!done && args.includes("add") && args.includes("-A")) {
      done = true
      if (kind === "draft") appendFileSync(log, "\nSOMEBODY ELSE\n")
      else {
        const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "outside-index") }
        const blob = run(root, ["hash-object", "-w", "--stdin"], { input: "# Log\n\nseed\n\nSOMEBODY ELSE\n" })
        run(root, ["read-tree", "HEAD"], { env })
        run(root, ["update-index", "--cacheinfo", `100644,${blob},track/existing/log.md`], { env })
        run(root, ["update-ref", "HEAD", run(root, ["commit-tree", run(root, ["write-tree"], { env }), "-p", "HEAD", "-m", "else"])])
      }
    }
    return spawnSync(command, args, options)
  }
  const result = await renameTrack({ deskRoot: root, input: { track: "track", to: "other" }, schedulePush() {}, spawnGit }).catch((e) => ({ refused: e.message }))
  assert.ok(done)
  const head = spawnSync("git", ["-C", root, "show", "HEAD:other/existing/log.md"], { encoding: "utf8" })
  console.log(`RACE ${kind}: result=${JSON.stringify(result).slice(0, 400)} head_new_log=${JSON.stringify(head.stdout)} ${head.stderr.trim()}`)
})

// Plaintask-style negative capability CI invariant:
// Desk's registered MCP tool surfaces must NEVER expose destructive or irreversible
// deletion tools (`rm`, `delete_repo`, `force_push`, `wipe`, `purge`, `empty_trash`, etc.).
// Keeps Epoch 3's "never irreversibly destructive" boundary enforced mechanically in CI.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { TOOL_NAMES } from "../../../../plugins/desk/mcp/src/tool-names.js"
import { FRONT_DOOR_TOOLS } from "../../../../plugins/desk/mcp/src/runtime/front-door.js"
import { TOOL_ANNOTATIONS } from "../../../../plugins/desk/mcp/src/runtime/hosted.js"
import { OPENCLAW_DESK_TOOLS } from "../../../../plugins/desk/openclaw.mjs"

const require = createRequire(import.meta.url)
const repoRoot = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)))
const { BROWSER_TOOL_NAMES } = require(path.join(repoRoot, "plugins", "desk", "mcp", "web.cjs"))
const openclawManifest = JSON.parse(readFileSync(path.join(repoRoot, "plugins", "desk", "openclaw.plugin.json"), "utf8"))

const FORBIDDEN_DESTRUCTIVE_NAMES = new Set([
  "rm",
  "rmdir",
  "unlink",
  "delete",
  "delete_file",
  "delete_repo",
  "delete_task",
  "delete_track",
  "remove_file",
  "force_push",
  "git_push_force",
  "reset_hard",
  "wipe",
  "purge",
  "destroy",
  "drop",
  "nuke",
  "empty_trash",
  "clear_desk",
  "prune_all",
  "format",
])

const FORBIDDEN_NAME_PATTERN = /(?:^|_)(?:rm|rmdir|unlink|delete|wipe|purge|destroy|nuke|empty_trash|force_push|reset_hard)(?:$|_)/iu

// The ONLY tools allowed to declare destructiveHint: true are reversible Git-tracked operations:
// `task_archive` (moves a folder into `_archive/`) and `desk_save` (commits non-card files to Git).
const ALLOWED_DESTRUCTIVE_HINT_TOOLS = Object.freeze(["desk_save", "task_archive"])

test("Desk MCP, front-door, OpenClaw, and desk-web surfaces never expose irreversible deletion tools", () => {
  const surfaces = [
    ["TOOL_NAMES", TOOL_NAMES],
    ["FRONT_DOOR_TOOLS", FRONT_DOOR_TOOLS.map((tool) => tool.name)],
    ["OPENCLAW_DESK_TOOLS", OPENCLAW_DESK_TOOLS],
    ["openclaw.plugin.json", openclawManifest.contracts.tools],
    ["desk-web", BROWSER_TOOL_NAMES],
  ]

  for (const [surface, names] of surfaces) {
    for (const name of names) {
      assert.equal(
        FORBIDDEN_DESTRUCTIVE_NAMES.has(name.toLowerCase()),
        false,
        `${surface}: exposes forbidden destructive tool "${name}"`,
      )
      assert.doesNotMatch(
        name,
        FORBIDDEN_NAME_PATTERN,
        `${surface}: tool name "${name}" matches forbidden irreversible-deletion pattern`,
      )
    }
  }
})

test("destructiveHint is restricted to reversible Git-tracked allowlist and read-only tools stay non-destructive", () => {
  const destructive = TOOL_NAMES.filter((name) => TOOL_ANNOTATIONS[name]?.destructiveHint === true).sort()
  assert.deepEqual(destructive, [...ALLOWED_DESTRUCTIVE_HINT_TOOLS])

  for (const name of ["desk_status", "desk_search", "desk_recall", "desk_ready", "desk_context", "desk_skill", "task_focus"]) {
    assert.equal(TOOL_ANNOTATIONS[name]?.readOnlyHint, true, `${name} must declare readOnlyHint: true`)
    assert.equal(TOOL_ANNOTATIONS[name]?.destructiveHint, false, `${name} must declare destructiveHint: false`)
  }
})

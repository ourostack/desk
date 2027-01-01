// The crew roster (`_meta/desks.md`'s alias/identity table) binds people to
// their own desks. A hub's routing registry and a spoke's
// pointer share the file name but are single-owner desks. Fixtures are
// synthetic and live in temporary folders only.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import nativeFs, { promises as fs } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import {
  CREW_ROSTER_FILE,
  CREW_ROSTER_KEY_COLUMNS,
  crewWorkspace,
  crewWorkspaceForActions,
  isCrewWorkspace,
  markdownTables,
  parseCrewRoster,
  readCrewRoster,
} from "../../../../../plugins/desk/mcp/src/desk/crew-roster.js"

const ROSTER = [
  "# Desks",
  "",
  "| alias | identity | path | repo | worker_variant | write_subtree |",
  "|-------|----------|------|------|----------------|---------------|",
  "| alex  | agarcia_corp | desks/alex | example-org/crew-workspace | crew | desks/alex |",
  "| bob   | bsmith | desks/bob | example-org/crew-workspace | crew | desks/bob |",
  "",
].join("\n")

// Only the shape follows a real hub: two routing tables, neither a roster.
const HUB = [
  "# Desks — an operator's desk registry",
  "",
  "## Solo desks",
  "| desk | local path | repo | account | launch |",
  "|---|---|---|---|---|",
  "| work-desk | ~/work-desk | example-org/work-desk | example-login | desk-work |",
  "",
  "## Crew desks",
  "| crew | local path | repo | your alias | launch |",
  "|---|---|---|---|---|",
  "| example-crew | ~/crews/example | example-org/crew | alex | crew-example |",
  "",
].join("\n")

const SPOKE = "# Desks — registry pointer (spoke desk)\n\nSee the hub desk.\n"

async function deskWith(registry) {
  const root = await mkTempRoot("desk-crew-roster-")
  if (registry !== null) {
    await fs.mkdir(path.join(root, "_meta"), { recursive: true })
    await fs.writeFile(path.join(root, CREW_ROSTER_FILE), registry)
  }
  return root
}

test("the roster's key columns are alias and identity, in _meta/desks.md", () => {
  assert.deepEqual([...CREW_ROSTER_KEY_COLUMNS], ["alias", "identity"])
  assert.ok(Object.isFrozen(CREW_ROSTER_KEY_COLUMNS))
  assert.equal(CREW_ROSTER_FILE, path.join("_meta", "desks.md"))
})

test("markdownTables splits each table on its own header and drops separator rows", () => {
  assert.deepEqual(markdownTables(HUB), [
    { header: ["desk", "local path", "repo", "account", "launch"], rows: [["work-desk", "~/work-desk", "example-org/work-desk", "example-login", "desk-work"]] },
    { header: ["crew", "local path", "repo", "your alias", "launch"], rows: [["example-crew", "~/crews/example", "example-org/crew", "alex", "crew-example"]] },
  ])
  assert.deepEqual(markdownTables("| A | B\n|:--|--:\n| x | y"), [{ header: ["a", "b"], rows: [["x", "y"]] }], "a missing trailing pipe is tolerated")
  assert.deepEqual(markdownTables(SPOKE), [])
  assert.deepEqual(markdownTables(""), [])
})

test("the documented roster parses to alias and identity rows", () => {
  assert.deepEqual(parseCrewRoster(ROSTER), [
    { alias: "alex", identity: "agarcia_corp" },
    { alias: "bob", identity: "bsmith" },
  ])
})

test("a hub's routing registry, a spoke's pointer and a partial table are not a roster", () => {
  assert.equal(parseCrewRoster(HUB), null)
  assert.equal(parseCrewRoster(SPOKE), null)
  assert.equal(parseCrewRoster("| alias | path |\n|---|---|\n| alex | desks/alex |\n"), null, "alias alone is not the binding")
  assert.equal(parseCrewRoster("| identity | path |\n|---|---|\n| agarcia | desks/alex |\n"), null, "identity alone is not the binding")
})

test("the roster is found in any table position and column order, and short rows read as empty cells", () => {
  const raw = `${HUB}\n## Roster\n\n| path | Identity | ALIAS |\n|---|---|---|\n| desks/cam | cam-login | cam |\n| desks/dee |\n`
  assert.deepEqual(parseCrewRoster(raw), [
    { alias: "cam", identity: "cam-login" },
    { alias: "", identity: "" },
  ])
})

test("readCrewRoster reads the desk's roster and is null for every desk without one", async () => {
  assert.deepEqual(readCrewRoster(await deskWith(ROSTER)), [
    { alias: "alex", identity: "agarcia_corp" },
    { alias: "bob", identity: "bsmith" },
  ])
  assert.equal(readCrewRoster(await deskWith(HUB)), null)
  assert.equal(readCrewRoster(await deskWith(SPOKE)), null)
  assert.equal(readCrewRoster(await deskWith(null)), null, "no file")
  const unreadable = await deskWith(null)
  await fs.mkdir(path.join(unreadable, CREW_ROSTER_FILE), { recursive: true })
  assert.equal(readCrewRoster(unreadable), null, "a directory in the file's place")
  assert.equal(readCrewRoster(null), null)
  assert.equal(readCrewRoster(""), null)
})

test("crewWorkspace fails closed when a crew workspace cannot be ruled out", async () => {
  assert.deepEqual(crewWorkspace(await deskWith(null)), { crew: false, roster: null }, "no file: single owner")
  assert.deepEqual(crewWorkspace(await deskWith(HUB)), { crew: false, roster: null }, "a hub: single owner")
  assert.deepEqual(crewWorkspace(await deskWith(SPOKE)), { crew: false, roster: null }, "a spoke: single owner")
  assert.deepEqual(crewWorkspace(await deskWith(ROSTER)).roster.map((row) => row.alias), ["alex", "bob"])
  assert.equal(crewWorkspace(await deskWith(ROSTER)).crew, true)
  for (const [registry, label] of [["", "an empty file"], ["# Desks\n", "a heading only"], ["| alias | identity |\n|---|---|\n", "an empty roster table"], ["| alias | identity |\n|---|---|\n| | orphan |\n", "rows with no alias"]]) {
    assert.deepEqual(crewWorkspace(await deskWith(registry)), { crew: false, roster: null }, `${label}: single owner`)
  }
  const emptyTableWithDesks = await deskWith("| alias | identity |\n|---|---|\n")
  await fs.mkdir(path.join(emptyTableWithDesks, "desks"), { recursive: true })
  assert.deepEqual(crewWorkspace(emptyTableWithDesks), { crew: true, roster: [] }, "an empty roster beside a desks/ folder still fails closed")

  const unreadable = await deskWith(null)
  await fs.mkdir(path.join(unreadable, CREW_ROSTER_FILE), { recursive: true })
  assert.deepEqual(crewWorkspace(unreadable), { crew: true, roster: [] }, "a file that exists but cannot be read")

  const aliasOnly = await deskWith("| alias | path |\n|---|---|\n| alex | desks/alex |\n")
  await fs.mkdir(path.join(aliasOnly, "desks", "alex"), { recursive: true })
  assert.deepEqual(crewWorkspace(aliasOnly), { crew: true, roster: [] }, "no roster, but a desks/ folder")
  const hubWithFile = await deskWith(HUB)
  await fs.writeFile(path.join(hubWithFile, "desks"), "not a folder\n")
  assert.deepEqual(crewWorkspace(hubWithFile), { crew: false, roster: null }, "a desks file is not a crew container")

  assert.deepEqual(crewWorkspace(null), { crew: false, roster: null })
  assert.deepEqual(crewWorkspace(""), { crew: false, roster: null })
})

test("a precaution against writing at a possible crew root is not proof of a crew", async () => {
  const root = await deskWith("| alias | identity |\n|---|---|\n")
  await fs.mkdir(path.join(root, "desks", "_template"), { recursive: true })
  await fs.writeFile(path.join(root, "desks", "_template", "AGENTS.md"), "Furniture dimensions\n")
  assert.equal(crewWorkspace(root).crew, true)
  assert.equal(crewWorkspaceForActions(root).crew, false)
  await fs.writeFile(path.join(root, CREW_ROSTER_FILE), ROSTER)
  assert.deepEqual(crewWorkspaceForActions(root), { crew: true, roster: readCrewRoster(root) })
  assert.equal(isCrewWorkspace(root), true)
})

test("a declaration can stand alone, but unrelated or broken JSON is not a declaration", async () => {
  const root = await deskWith(HUB)
  await fs.mkdir(path.join(root, "desks"))
  const file = path.join(root, "_meta", "crew.json")
  for (const text of ["{", "null", "[]", "7", '{"note":"other"}', '{"schema_version":0}', '{"tooling":null}', '{"tooling":[]}']) {
    await fs.writeFile(file, text)
    assert.equal(crewWorkspaceForActions(root).crew, false, text)
  }
  for (const text of ["{}", '{"schema_version":1}', '{"tooling":{"repo":"example/team"}}']) {
    await fs.writeFile(file, text)
    assert.deepEqual(crewWorkspaceForActions(root), { crew: true, roster: [] }, text)
    assert.equal(isCrewWorkspace(root), true)
  }
})

test("a metadata read failure names the path instead of claiming a crew", async (t) => {
  const root = await deskWith(ROSTER)
  const file = path.join(root, CREW_ROSTER_FILE)
  const { readFileSync } = nativeFs
  t.mock.method(nativeFs, "readFileSync", (target, ...args) => {
    if (target === file) throw Object.assign(new Error("cannot read roster"), { code: "EACCES", path: file })
    return readFileSync(target, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  assert.deepEqual(crewWorkspaceForActions(root), { crew: false, roster: null, obstacle: CREW_ROSTER_FILE })
})

test("crewWorkspace counts a roster path it cannot check, or desks/ without a roster file, as crew", { skip: process.platform === "win32" && "symlinks and permission bits differ on Windows" }, async () => {
  const dangling = await deskWith(null)
  await fs.mkdir(path.join(dangling, "_meta"), { recursive: true })
  await fs.symlink(path.join(dangling, "nowhere.md"), path.join(dangling, CREW_ROSTER_FILE))
  await fs.mkdir(path.join(dangling, "desks", "alex"), { recursive: true })
  assert.deepEqual(crewWorkspace(dangling), { crew: true, roster: [] }, "a dangling symlink beside desks/")

  const danglingSolo = await deskWith(null)
  await fs.mkdir(path.join(danglingSolo, "_meta"), { recursive: true })
  await fs.symlink(path.join(danglingSolo, "nowhere.md"), path.join(danglingSolo, CREW_ROSTER_FILE))
  assert.deepEqual(crewWorkspace(danglingSolo), { crew: true, roster: [] }, "a roster path that exists but cannot be read")

  const noFile = await deskWith(null)
  await fs.mkdir(path.join(noFile, "desks", "alex"), { recursive: true })
  assert.deepEqual(crewWorkspace(noFile), { crew: true, roster: [] }, "desks/ with no roster file")

  const sealed = await deskWith(ROSTER)
  await fs.mkdir(path.join(sealed, "desks"), { recursive: true })
  await fs.chmod(path.join(sealed, "_meta"), 0o000)
  try {
    if (process.getuid?.() !== 0) assert.deepEqual(crewWorkspace(sealed), { crew: true, roster: [] }, "an unsearchable _meta/")
  } finally {
    await fs.chmod(path.join(sealed, "_meta"), 0o755)
  }
})

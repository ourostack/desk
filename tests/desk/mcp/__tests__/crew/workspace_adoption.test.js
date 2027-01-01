// crew.js join --adopt-existing <reviewed-commit>: an existing, unregistered desk folder is reused as the member's own desk
// instead of being refused. The preview offers the reviewed commit; the apply keeps every existing file byte for byte,
// adds only the missing template files, records an adoption checkpoint and lands the roster row. Every refusal below
// writes nothing.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { lstatSync, mkdirSync, mkdtempSync, promises as fs, renameSync, symlinkSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { bareGit, fakeGh, git, noWait, onMain, pushFromElsewhere, secondClone, startedTeamRepo, teamRepo } from "./_fixtures.js"
import { joinWorkspace } from "../../../../../plugins/desk/mcp/src/crew/workspace.js"
import { readCrewRoster } from "../../../../../plugins/desk/mcp/src/desk/crew-roster.js"
import { removeTree, removeTreeSync } from "../_remove_tree.js"

const NOW = () => 1767225600000
const ME = "newbie_example"
const DESK = "desks/newbie"
const MINE = { [`${DESK}/AGENTS.md`]: "# my own agents file\r\nkept   exactly\n", [`${DESK}/notes/deep/idea.md`]: "idea without final newline", [`${DESK}/blob.bin`]: Buffer.from([0, 255, 1, 254, 13, 10]) }
const COMPLETE = { [`${DESK}/AGENTS.md`]: "# mine\n", [`${DESK}/README.md`]: "# readme mine\n", [`${DESK}/_meta/friction.md`]: "friction mine\n" }

// A CIT-shaped repository started as a dual-repo workspace, and the new member's own clone of it.
async function startWorkspaceFixture() {
  const repo = await startedTeamRepo()
  const clone = path.join(repo.base, "member")
  run(["clone", "-q", repo.bare, clone])
  git(clone, ["config", "user.email", "new@example.com"])
  git(clone, ["config", "user.name", "New Member"])
  git(clone, ["remote", "set-url", "origin", "https://github.com/acme/team.git"])
  return { ...repo, clone }
}

const ghFor = (repo, options = {}) => fakeGh(repo.bare, { accounts: [ME], ...options })
const join = (repo, extra = {}) => ({ repo: repo.clone, spawnGit: repo.spawnGit, gh: ghFor(repo).gh, identity: ME, alias: "newbie", wait: noWait, now: NOW, ...extra })

// A started workspace whose main already holds an unregistered desk folder `files`, and the member's clone of it.
async function withDesk(files = MINE, { message = "someone's folder" } = {}) {
  const repo = await startWorkspaceFixture()
  await pushFromElsewhere(repo, files, message)
  git(repo.clone, ["pull", "-q", "--ff-only", repo.bare, "main"])
  return repo
}

const previewOf = async (repo, extra = {}) => (await joinWorkspace(join(repo, extra))).adoption

// A change straight onto main in the bare repository, as a teammate's would be (synchronously, so it can sit inside a hook).
function teammateSync(repo, change, message = "teammate change") {
  const other = path.join(repo.base, `racer-${Math.random().toString(36).slice(2, 8)}`)
  run(["clone", "-q", repo.bare, other])
  change(other)
  git(other, ["add", "-A"])
  git(other, ["-c", "user.email=o@example.com", "-c", "user.name=O", "commit", "-q", "--allow-empty", "-m", message])
  git(other, ["push", "-q", "origin", "main"])
}

// Every fixture git call must succeed; a failed one would silently test a different condition.
function run(args, options = {}) {
  const result = spawnSync("git", args, options)
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr?.toString() ?? result.error?.message}`)
  return result
}

// Link-refusal cases need real symbolic links, both from the OS and from Git's checkout. Only an explicit "not supported / not permitted" answer skips them,
// with its reason; any other error, or a result that is not a link, fails the suite rather than reading as a supported skip.
const UNSUPPORTED_CODES = new Set(["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"])
const NO_SYMLINKS = (() => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "crew-symlink-probe-"))
  try {
    try {
      symlinkSync("target", path.join(dir, "link"), "file")
    } catch (error) {
      if (UNSUPPORTED_CODES.has(error.code)) return `the OS refuses symbolic links here (${error.code})`
      throw error
    }
    assert.ok(lstatSync(path.join(dir, "link")).isSymbolicLink(), "a created symbolic link must read back as a link")
    // Git must also check a committed link out as a link when told to, as the fixtures' clones are.
    const origin = path.join(dir, "origin")
    run(["init", "-q", "-b", "main", origin])
    symlinkSync("target", path.join(origin, "link"))
    run(["-C", origin, "-c", "core.symlinks=true", "add", "link"])
    run(["-C", origin, "-c", "user.email=o@example.com", "-c", "user.name=O", "commit", "-q", "-m", "link"])
    run(["clone", "-q", "-c", "core.symlinks=true", origin, path.join(dir, "clone")])
    return lstatSync(path.join(dir, "clone", "link")).isSymbolicLink() ? false : "Git checks committed links out as plain files here even with core.symlinks=true"
  } finally {
    removeTreeSync(dir)
  }
})()
const linkTest = { skip: NO_SYMLINKS }

// Link fixtures' own clones set this explicitly; nothing shared or global is written.
const enableLinks = (clone) => run(["-C", clone, "config", "core.symlinks", "true"])

function makeLink(target, at) {
  symlinkSync(target, at)
  assert.ok(lstatSync(at).isSymbolicLink(), `${at} must be a symbolic link`)
}

// Stages a link in a teammate's clone and proves git records it as a link (mode 120000), not as a copy.
function stageLink(dir, target, relative) {
  enableLinks(dir)
  makeLink(target, path.join(dir, relative))
  run(["-C", dir, "add", "-A"])
  assert.match(run(["-C", dir, "ls-files", "-s", "--", relative], { encoding: "utf8" }).stdout, /^120000 /u)
}

const writeIn = (dir, name, text) => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
  writeFileSync(path.join(dir, name), text)
}

test("an unregistered desk is refused with an adoption offer: the reviewed commit, what is preserved and what is missing", async () => {
  const repo = await withDesk()
  const refused = await joinWorkspace(join(repo))
  assert.equal(refused.state, "refused")
  assert.match(refused.message, /desks\/newbie\/ already exists and does not match the template/u)
  assert.match(refused.message, /preview with --adopt-existing [0-9a-f]{40}\. Nothing was written\.$/u)
  assert.equal(refused.adoption.revision, git(repo.clone, ["rev-parse", "HEAD"]))
  assert.deepEqual(refused.adoption.preserved, [`${DESK}/AGENTS.md`, `${DESK}/blob.bin`, `${DESK}/notes/deep/idea.md`])
  assert.deepEqual(refused.adoption.missing, [`${DESK}/README.md`, `${DESK}/_meta/friction.md`])
})

test("adoption preview and apply: existing files stay byte for byte, only missing template files are added, the row is registered", async () => {
  const repo = await withDesk()
  const revision = (await previewOf(repo)).revision
  const plan = await joinWorkspace(join(repo, { adoptExisting: revision }))
  assert.equal(plan.state, "plan", plan.message)
  assert.match(plan.message, /^Plan only: nothing was written\. Adopting desks\/newbie\/ preserves every existing file, adds 2 missing template files and then the roster row/u)
  assert.equal(plan.adoption.revision, revision)
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), revision)
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")

  const before = Object.fromEntries(Object.keys(MINE).map((file) => [file, run(["--git-dir", repo.bare, "show", `main:${file}`]).stdout]))
  const result = await joinWorkspace(join(repo, { adoptExisting: revision, apply: true }))
  assert.equal(result.state, "joined", result.message)
  for (const [file, bytes] of Object.entries(before)) assert.deepEqual(run(["--git-dir", repo.bare, "show", `main:${file}`]).stdout, bytes, file)
  assert.deepEqual(Buffer.from(await fs.readFile(path.join(repo.clone, `${DESK}/blob.bin`))), MINE[`${DESK}/blob.bin`])
  assert.equal(onMain(repo.bare, `${DESK}/README.md`), onMain(repo.bare, "desks/_template/README.md").replaceAll("{{alias}}", "newbie"))
  assert.ok(onMain(repo.bare, `${DESK}/_meta/friction.md`) !== null)
  assert.deepEqual(readCrewRoster(repo.clone).map((row) => row.alias), ["test-founder", "newbie"])
  const checkpoint = bareGit(repo.bare, ["log", "--format=%B%x00", "-n", "2", "main"]).split("\0").map((body) => body.trim())
  assert.match(checkpoint[0], /^Crew: add newbie to the roster/u)
  assert.equal(checkpoint[1], `Crew: adopt newbie's desk\n\nCrew-Identity: ${ME}\nCrew-Adoption: ${DESK}`)
  assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
})

test("adopting a desk that already holds every template file records an empty checkpoint and changes no file", async () => {
  const repo = await withDesk(COMPLETE)
  const revision = (await previewOf(repo)).revision
  assert.deepEqual((await previewOf(repo)).missing, [])
  const result = await joinWorkspace(join(repo, { adoptExisting: revision, apply: true }))
  assert.equal(result.state, "joined", result.message)
  assert.equal(onMain(repo.bare, `${DESK}/AGENTS.md`), "# mine\n")
  assert.equal(bareGit(repo.bare, ["show", "--stat", "--format=%s", "main~1"]), "Crew: adopt newbie's desk")
  assert.equal(bareGit(repo.bare, ["diff", "--name-only", "main~2", "main~1"]), "")
})

test("a revision that is short, not hex, upper case, not a string or not a commit is refused", async () => {
  const repo = await withDesk()
  const full = (await previewOf(repo)).revision
  for (const bad of [full.slice(0, 7), "z".repeat(40), full.toUpperCase(), "0".repeat(40), 12345, ""]) {
    const result = await joinWorkspace(join(repo, { adoptExisting: bad, apply: true }))
    assert.equal(result.state, "refused", String(bad))
    assert.match(result.message, /adoption needs the full reviewed commit from a fresh join preview/u)
  }
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), full)
})

test("adopting when the desk is absent is refused", async () => {
  const repo = await startWorkspaceFixture()
  const result = await joinWorkspace(join(repo, { adoptExisting: git(repo.clone, ["rev-parse", "HEAD"]) }))
  assert.equal(result.state, "refused")
  assert.match(result.message, /Run the join preview again before choosing how to join: desks\/newbie\/ is absent/u)
})

test("a revision from before the desk existed, or one the desk has changed since, is refused as changed", async () => {
  const repo = await withDesk()
  const before = git(repo.clone, ["rev-parse", "HEAD~1"])
  const old = await joinWorkspace(join(repo, { adoptExisting: before }))
  assert.equal(old.state, "refused")
  assert.match(old.message, /desks\/newbie\/ changed since the adoption preview/u)

  const reviewed = git(repo.clone, ["rev-parse", "HEAD"])
  await pushFromElsewhere(repo, { [`${DESK}/notes/deep/idea.md`]: "edited after review" })
  git(repo.clone, ["pull", "-q", "--ff-only", repo.bare, "main"])
  const changed = await joinWorkspace(join(repo, { adoptExisting: reviewed, apply: true }))
  assert.equal(changed.state, "refused")
  assert.match(changed.message, /desks\/newbie\/ changed since the adoption preview; preview again/u)
  assert.equal(onMain(repo.bare, "_meta/desks.md").includes("newbie"), false)

  // The template changing is as much a change.
  const fresh = await withDesk()
  const reviewedFresh = git(fresh.clone, ["rev-parse", "HEAD"])
  await pushFromElsewhere(fresh, { "desks/_template/extra.md": "new template file\n" })
  git(fresh.clone, ["pull", "-q", "--ff-only", fresh.bare, "main"])
  const template = await joinWorkspace(join(fresh, { adoptExisting: reviewedFresh }))
  assert.match(template.message, /desks\/_template\/ changed since the adoption preview/u)
})

test("conflicting reservations and pending claims block adoption, and say what to reconcile", async () => {
  const roster = (repo) => onMain(repo.bare, "_meta/desks.md")
  const reserved = await withDesk()
  const revision = (await previewOf(reserved)).revision
  await pushFromElsewhere(reserved, { "_meta/desks.md": `${roster(reserved)}| other | other_example | desks/newbie/sub | acme/team | crew | desks/other |\n` })
  git(reserved.clone, ["pull", "-q", "--ff-only", reserved.bare, "main"])
  const overlap = await joinWorkspace(join(reserved, { adoptExisting: git(reserved.clone, ["rev-parse", "HEAD"]) }))
  assert.match(overlap.message, /desks\/newbie\/ overlaps a registered path for other_example; reconcile that reservation first/u)
  assert.notEqual(revision, undefined)

  const parent = await withDesk()
  await pushFromElsewhere(parent, { "_meta/desks.md": `${roster(parent)}| solo | solo_example | desks/ | acme/team | crew | |\n` })
  git(parent.clone, ["pull", "-q", "--ff-only", parent.bare, "main"])
  assert.match((await joinWorkspace(join(parent, { adoptExisting: git(parent.clone, ["rev-parse", "HEAD"]) }))).message, /overlaps a registered path for solo_example/u)

  const anon = await withDesk()
  await pushFromElsewhere(anon, { "_meta/desks.md": `${roster(anon)}| nameless |  | desks/newbie |  |  |\n` })
  git(anon.clone, ["pull", "-q", "--ff-only", anon.bare, "main"])
  assert.match((await joinWorkspace(join(anon, { adoptExisting: git(anon.clone, ["rev-parse", "HEAD"]) }))).message, /overlaps a registered path for another member/u)

  const claimed = await withDesk(MINE, { message: "added for someone\n\nCrew-Identity: other_example" })
  const claim = await joinWorkspace(join(claimed, { adoptExisting: git(claimed.clone, ["rev-parse", "HEAD"]) }))
  assert.equal(claim.state, "refused")
  assert.match(claim.message, /desks\/newbie\/ has a pending claim for other_example; reconcile that claim first/u)

  const unverifiable = await withDesk()
  await pushFromElsewhere(unverifiable, { "notes.txt": "x" }, "checkpoint\n\nCrew-Adoption: desks/newbie")
  git(unverifiable.clone, ["pull", "-q", "--ff-only", unverifiable.bare, "main"])
  const unclear = await joinWorkspace(join(unverifiable, { adoptExisting: git(unverifiable.clone, ["rev-parse", "HEAD"]) }))
  assert.match(unclear.message, /has an unverifiable pending adoption claim; reconcile that claim first/u)
})

test("a linked registry never looks empty to ordinary join or adoption", linkTest, async () => {
  const registry = await withDesk()
  const lnk = path.join(registry.clone, "_meta", "desks.md")
  await fs.rename(lnk, `${lnk}.real`)
  makeLink(`${lnk}.real`, lnk)
  for (const args of [{ identity: "test-founder-placeholder" }, { adoptExisting: git(registry.clone, ["rev-parse", "HEAD"]) }]) {
    const result = await joinWorkspace(join(registry, args))
    assert.equal(result.state, "refused")
    assert.match(result.message, /Check _meta\/desks\.md.*regular, readable.*status again/u)
  }
})

test("adoption rechecks a registry replaced by a link after status", linkTest, async () => {
  const repo = await withDesk()
  const revision = git(repo.clone, ["rev-parse", "HEAD"])
  const file = path.join(repo.clone, "_meta", "desks.md")
  const spawnGit = (cmd, args, options) => {
    if (args.includes(`${revision}:${DESK}`)) {
      renameSync(file, `${file}.real`)
      makeLink(`${file}.real`, file)
    }
    return repo.spawnGit(cmd, args, options)
  }
  const result = await joinWorkspace(join(repo, { adoptExisting: revision, spawnGit }))
  assert.match(result.message, /adoption never follows registry links/u)
})

test("an unfinished explicit adoption by someone else blocks a plain join and points to --adopt-existing for the owner", async () => {
  const repo = await withDesk(COMPLETE, { message: "adopted\n\nCrew-Identity: newbie_example\nCrew-Adoption: desks/newbie" })
  const plain = await joinWorkspace(join(repo))
  assert.equal(plain.state, "refused")
  assert.match(plain.message, /has an unfinished explicit adoption; review a fresh inventory and continue with --adopt-existing/u)
  assert.match(plain.message, /; review the adoption inventory/u)
  const other = await joinWorkspace(join(repo, { identity: "other_example", alias: "newbie" }))
  assert.match(other.message, /adoption cannot proceed: desks\/newbie\/ has a pending claim for newbie_example/u)
})

test("the clone and the reviewed tree must be clean and plain: uncommitted, ignored, linked and colliding paths are refused", async () => {
  const dirty = await withDesk()
  const revision = git(dirty.clone, ["rev-parse", "HEAD"])
  writeFileSync(path.join(dirty.clone, "stray.txt"), "x")
  assert.match((await joinWorkspace(join(dirty, { adoptExisting: revision }))).message, /uncommitted changes; preserve and commit them before previewing adoption/u)
  await fs.rm(path.join(dirty.clone, "stray.txt"))

  writeFileSync(path.join(dirty.clone, DESK, "untracked.md"), "x")
  assert.match((await joinWorkspace(join(dirty, { adoptExisting: revision }))).message, /uncommitted changes|untracked or ignored files outside the reviewed commit/u)
  await fs.rm(path.join(dirty.clone, DESK, "untracked.md"))
})

test("a working-tree file replaced by a link is refused", linkTest, async () => {
  const linked = await withDesk()
  const target = path.join(linked.clone, DESK, "AGENTS.md")
  await fs.rm(target)
  makeLink(path.join(linked.clone, "README.md"), target)
  assert.match((await joinWorkspace(join(linked, { adoptExisting: git(linked.clone, ["rev-parse", "HEAD"]) }))).message, /is not a regular file; adoption never follows links|uncommitted changes/u)
})

test("committed links are refused", linkTest, async () => {
  const link = await withDesk()
  teammateSync(link, (dir) => stageLink(dir, "../../README.md", `${DESK}/link.md`))
  enableLinks(link.clone)
  git(link.clone, ["pull", "-q", "--ff-only", link.bare, "main"])
  assert.ok(lstatSync(path.join(link.clone, DESK, "link.md")).isSymbolicLink())
  assert.match((await joinWorkspace(join(link, { adoptExisting: git(link.clone, ["rev-parse", "HEAD"]) }))).message, /desks\/newbie\/link\.md is not a regular file; adoption never follows links/u)

  const folderLink = await withDesk()
  teammateSync(folderLink, (dir) => stageLink(dir, "../_shared", `${DESK}/shared`))
  enableLinks(folderLink.clone)
  git(folderLink.clone, ["pull", "-q", "--ff-only", folderLink.bare, "main"])
  assert.match((await joinWorkspace(join(folderLink, { adoptExisting: git(folderLink.clone, ["rev-parse", "HEAD"]) }))).message, /desks\/newbie\/shared is not a regular file/u)
})

test("collisions with template paths and ignored files are refused", async () => {
  const file = await withDesk({ [`${DESK}/_meta`]: "a file where the template has a folder\n" })
  assert.match((await joinWorkspace(join(file, { adoptExisting: git(file.clone, ["rev-parse", "HEAD"]) }))).message, /desks\/newbie\/_meta collides with a template directory/u)

  const dir = await withDesk({ [`${DESK}/AGENTS.md/inner.md`]: "a folder where the template has a file\n" })
  assert.match((await joinWorkspace(join(dir, { adoptExisting: git(dir.clone, ["rev-parse", "HEAD"]) }))).message, /desks\/newbie\/AGENTS\.md collides with a template file/u)

  const desks = await startWorkspaceFixture()
  await removeTree(path.join(desks.clone, "desks", "newbie"))
  teammateSync(desks, (dir2) => writeIn(dir2, `${DESK}/AGENTS.md`, "x"))
  git(desks.clone, ["pull", "-q", "--ff-only", desks.bare, "main"])
  const ignored = path.join(desks.clone, ".git", "info", "exclude")
  await fs.appendFile(ignored, "*.cache\n")
  writeFileSync(path.join(desks.clone, DESK, "x.cache"), "ignored")
  assert.match((await joinWorkspace(join(desks, { adoptExisting: git(desks.clone, ["rev-parse", "HEAD"]) }))).message, /untracked or ignored files outside the reviewed commit/u)
})

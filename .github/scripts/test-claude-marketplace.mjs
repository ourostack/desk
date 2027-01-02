// Exercise the documented GitHub install against a local remote. A directory
// marketplace loads relative paths in place and never tests the update cache.
// Git may use only the local remote here, so a listing fetched over SSH fails, as it does with no GitHub key.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { run } from "../../scripts/check-claude-plugin-load.cjs"
import { validatePluginMetadata } from "../../scripts/validate-skills.cjs"

const root = mkdtempSync(path.join(tmpdir(), "desk-marketplace-"))
const repo = path.join(root, "desk")
const env = {
  PATH: process.env.PATH, HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: path.join(root, "existing"),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0",
}
const exec = (cmd, args, options) => execFileSync(cmd, args, {
  cwd: repo, env, encoding: "utf8", timeout: 30000, stdio: ["pipe", "pipe", "pipe"], ...options,
}).trim()
const git = (...args) => exec("git", args)
const cli = process.env.CLAUDE_BIN || "claude"
const claude = (...args) => exec(cli, ["plugin", ...args], { cwd: root })
const catalog = ".claude-plugin/marketplace.json"
const manifest = "plugins/desk/.claude-plugin/plugin.json"
const plugin = "desk@ourostack"
const installed = () => JSON.parse(claude("list", "--json")).find(({ id }) => id === plugin)
const install = (source = "https://github.com/ourostack/desk.git") => {
  claude("marketplace", "add", source)
  const { status, error, stdout, stderr } = spawnSync(cli, ["plugin", "install", plugin], { cwd: root, env, encoding: "utf8", timeout: 30000 })
  if (error) throw error
  const output = `${stdout}\n${stderr}`
  assert.equal(status, 0, output)
  if (source.startsWith("https:")) assert.doesNotMatch(output, /git@github\.com|looking up the released versions .* failed/iu)
}

try {
  mkdirSync(repo)
  git("init", "-q", "-b", "main")
  git("config", "user.name", "Fixture")
  git("config", "user.email", "fixture@example.invalid")
  git("config", "--file", env.GIT_CONFIG_GLOBAL, `url.${pathToFileURL(repo)}.insteadOf`, "https://github.com/ourostack/desk.git")

  // Use the tracked candidate files, including Desk's real dependencies.
  const cwd = path.resolve(import.meta.dirname, "../..")
  const tracked = exec("git", ["ls-files", "-z", "--", ".claude-plugin", "plugins"], { cwd })
  exec("git", ["checkout-index", "-zf", "--stdin", `--prefix=${repo}/`], { cwd, input: tracked })
  git("add", "-f", ".claude-plugin", "plugins")
  const candidate = git("write-tree")
  git("checkout-index", "--all", `--prefix=${root}/checked/`)

  // An existing install starts with the original, relative-path listing.
  const old = JSON.parse(readFileSync(path.join(repo, manifest), "utf8"))
  const expected = old.version
  old.version = "0.0.1"
  const market = JSON.parse(readFileSync(path.join(repo, catalog), "utf8"))
  Object.assign(market.plugins.find(({ name }) => name === "desk"), { source: "./plugins/desk", version: old.version })
  writeFileSync(path.join(repo, manifest), JSON.stringify(old))
  writeFileSync(path.join(repo, catalog), JSON.stringify(market))
  git("commit", "-qam", "Old marketplace")
  install("ourostack/desk")
  assert.equal(installed().version, old.version)

  // Main records the release as a second parent, keeping its own older
  // manifest and an unreleased change.
  const release = git("commit-tree", candidate, "-p", "main", "-m", `Release Desk ${expected}`)
  git("branch", "release", release)
  git("restore", "--source=release", "--staged", "--worktree", "--", catalog)
  writeFileSync(path.join(repo, "plugins/desk/README.md"), "Unreleased change\n")
  git("add", "plugins/desk/README.md")
  const record = git("commit-tree", git("write-tree"), "-p", "main", "-p", "release", "-m", `Record Desk ${expected} on main`)
  git("update-ref", "refs/heads/main", record)

  for (const profile of ["existing", "fresh"]) {
    if (profile === "existing") {
      claude("marketplace", "update", "ourostack")
      claude("update", plugin)
    } else {
      env.CLAUDE_CONFIG_DIR = path.join(root, profile)
      install()
    }
    const desk = installed()
    assert.equal(desk.version, expected, `${profile}: Claude Code missed the stable release`)
    assert.deepEqual(desk.errors ?? [], [], `${profile}: Desk had load errors`)
    assert.ok(!desk.noteDetails?.some(note => note.type === "plugin-agent-setting-deprecated"), `${profile}: Desk sets Claude's agent from the plugin`)
    git("diff", "--no-index", "--exit-code", "--stat", "--", path.join(root, "checked/plugins/desk"), desk.installPath)
    console.log(`${profile}: ${plugin} ${expected} matches the checked files`)
  }

  // Keep the load check on the candidate, even for sources that normally clone GitHub.
  process.exitCode = run({ env: { ...env, CLAUDE_BIN: process.env.CLAUDE_BIN }, tmpDir: root })

  // Between merge and release, the candidate's catalog serves today's stable
  // Desk with tomorrow's dependencies. Check that combination separately.
  git("fetch", "--quiet", "--depth=1", "--no-tags", pathToFileURL(cwd).href, "refs/remotes/origin/release")
  const stableDesk = JSON.parse(git("show", `FETCH_HEAD:${manifest}`))
  validatePluginMetadata({ repoRoot: cwd, stableDesk })
  git("update-ref", "refs/heads/release", "FETCH_HEAD")
  env.CLAUDE_CONFIG_DIR = path.join(root, "mixed")
  install()
  const mixed = installed()
  assert.equal(mixed.version, stableDesk.version)
  assert.deepEqual(mixed.errors ?? [], [], "Stable Desk cannot load with the proposed marketplace dependencies")
  console.log(`Stable ${plugin} ${mixed.version} loads with the proposed marketplace dependencies`)
} finally {
  rmSync(root, { recursive: true, force: true })
}

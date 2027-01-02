import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  BOOT_STAND_DOWN,
  DESK_SETUP_DIRECTION,
  START,
  claudeBootRoot,
  copilotBootRoot,
  copilotStartupDirection,
  deskStartupDirection,
  resolveStartupRoot,
} from "../../../../../plugins/desk/mcp/src/util/startup-direction.js"
import { removeTreeSync } from "../_remove_tree.js"

const mcpRoot = path.resolve(fileURLToPath(new URL("../../../../../plugins/desk/mcp", import.meta.url)))
const script = path.join(mcpRoot, "scripts", "resolve-desk-root.js")

// The stand-down rule every startup line carries: a child with a bounded brief, or a session told not to boot, follows its brief and ignores the boot's instructions.
const STAND_DOWN = /The boot's instructions are for the operator's session: a child agent with a bounded brief, or a session the operator told not to boot, follows its brief and ignores them\./u

// A temporary HOME with a ~/desk fallback that has the desk layout, a solo desk, a crew-shaped workspace and a plain repository.
function withSandbox(body) {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "desk-startup-line-")))
  try {
    const home = path.join(scratch, "home")
    const fallback = path.join(home, "desk")
    const solo = path.join(scratch, "solo")
    const crew = path.join(scratch, "crew")
    const codeRepo = path.join(scratch, "code-repo")
    for (const dir of [path.join(fallback, "_meta"), path.join(fallback, "_archive"), path.join(solo, "_meta"), path.join(solo, "_archive"), path.join(crew, "_meta"), path.join(crew, "desks"), codeRepo]) {
      mkdirSync(dir, { recursive: true })
    }
    const malformed = path.join(scratch, "bad.json")
    writeFileSync(malformed, "{")
    body({ env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home }, home, fallback, solo, crew, codeRepo, malformed })
  } finally {
    removeTreeSync(scratch)
  }
}

test("the startup line names the bound root and where it came from", () => {
  for (const [source, label] of [
    ["explicit-root", "the root passed to Desk"],
    ["host-session-root", "the root passed to Desk"],
    ["host-project", "the project folder"],
    ["activation-config", "the saved desk binding"],
    ["env:DESK", "the DESK environment variable"],
    ["home_fallback", "a home-folder fallback"],
    ["repo_owner_desk", "the desk matching the session's repository owner"],
    ["overlay_home_fallback", "the home-folder desk of a work overlay loaded in this session"],
  ]) {
    const line = deskStartupDirection({ root: "/desks/one", source })
    assert.ok(line.startsWith(`Desk startup: $DESK is /desks/one (${label}). `), `${source}: ${line}`)
    assert.match(line, /Desk runs the session boot itself, so there is nothing for you to run/u)
    assert.match(line, /An overlay that launches Desk with its own root binds that root instead; desk_status reports the root Desk actually bound/u)
  }
})

test("the startup line routes to setup only when no desk is found", () => {
  for (const bound of [null, undefined, { root: null }]) {
    const line = deskStartupDirection(bound)
    assert.match(line, /^Desk startup: no desk is bound yet, so Desk is in setup mode and no boot ran\./u)
    assert.match(line, /desk:first-run-bootstrap by default/u)
    assert.match(line, /crew:join-crew/u)
    assert.match(line, /Do not offer to continue without Desk/u)
  }
})

test("an unreadable root configuration is reported as unreadable, never as setup mode", () => {
  const line = deskStartupDirection({ root: null, error: "desk-mcp: activation config /x must be valid JSON" })
  assert.match(line, /^Desk startup: Desk's root configuration could not be read \(desk-mcp: activation config \/x must be valid JSON\), so this hook cannot say which desk is bound\./u)
  assert.match(line, /desk_status reports the actual state/u)
  assert.doesNotMatch(line, /no desk is bound yet|setup mode|\$DESK is/u)
})

test("a binding whose folder is missing is named as unusable, never as setup mode or another desk", () => {
  const line = deskStartupDirection({ root: null, unavailable: { path: "/gone/desk", message: "desk-mcp: the saved desk binding /b.json names /gone/desk, which does not exist. Desk does not fall back to another desk." } })
  assert.match(line, /^Desk startup: Desk cannot use the desk it is bound to \(desk-mcp: the saved desk binding \/b\.json names \/gone\/desk, which does not exist\./u)
  assert.match(line, /desk_status reports root_unavailable with the fix/u)
  assert.match(line, /desk:first-run-bootstrap/u)
  assert.doesNotMatch(line, /no desk is bound yet|\$DESK is/u)
  withSandbox(({ env, fallback }) => {
    const binding = path.join(env.HOME, "binding.json")
    writeFileSync(binding, JSON.stringify({ schema_version: 1, desk: { root: path.join(env.HOME, "moved") } }))
    const bound = resolveStartupRoot({ env: { ...env, DESK: fallback }, homeDir: env.HOME, activationConfigPath: binding })
    assert.equal(bound.root, null)
    assert.equal(bound.unavailable.path, path.join(env.HOME, "moved"))
    assert.match(bound.unavailable.message, /does not fall back/u)
    const saved = copilotStartupDirection({ env: { ...env, DESK_ACTIVATION_CONFIG: binding }, homeDir: env.HOME })
    assert.match(saved, /Desk cannot use the desk it is bound to/u)
    assert.match(saved, /rebind with desk:first-run-bootstrap/u)
    assert.equal(saved.split("does not fall back").length, 2, "the line says it once")
    const fromEnv = copilotStartupDirection({ env: { ...env, DESK: path.join(env.HOME, "moved") }, homeDir: env.HOME })
    assert.match(fromEnv, /correct or unset DESK and reconnect the Desk MCP server/u)
    assert.match(fromEnv, /start a new desk there, follow desk:first-run-bootstrap/u)
    for (const DESK of [binding, path.join(binding, "sub", "desk")]) {
      assert.doesNotMatch(copilotStartupDirection({ env: { ...env, DESK }, homeDir: env.HOME }), /first-run-bootstrap/u)
    }
    const other = path.join(env.HOME, "other")
    mkdirSync(path.join(other, "desk"), { recursive: true })
    assert.deepEqual(resolveStartupRoot({ env: { ...env, DESK: fallback }, homeDir: env.HOME, cwd: other }), { root: fallback, source: "env:DESK" })
    assert.equal(fromEnv.split("does not fall back").length, 2, "the line says it once")
    assert.equal(resolveStartupRoot({ env, homeDir: env.HOME, explicitRoot: path.join(env.HOME, "nope") }).unavailable.path, path.join(env.HOME, "nope"))
  })
})

test("resolveStartupRoot separates a missing desk from an unreadable configuration", () => {
  withSandbox(({ env, fallback, malformed }) => {
    assert.deepEqual(resolveStartupRoot({ env, homeDir: env.HOME }), { root: fallback, source: "home_fallback" })
    removeTreeSync(fallback)
    assert.deepEqual(resolveStartupRoot({ env, homeDir: env.HOME }), { root: null })
    const broken = resolveStartupRoot({ env, homeDir: env.HOME, activationConfigPath: malformed })
    assert.equal(broken.root, null)
    assert.match(broken.error, /must be valid JSON/u)
  })
})

test("Copilot resolves the root with the session folder as the project folder, exactly as the server will", () => {
  withSandbox(({ env, fallback, solo, crew, codeRepo, malformed }) => {
    const copilot = (extra, sessionFolder) => copilotStartupDirection({ env: { ...env, ...extra }, sessionFolder, homeDir: env.HOME })
    // An ordinary folder: one root, the one the server binds.
    assert.equal(copilot({}, codeRepo), deskStartupDirection({ root: fallback, source: "home_fallback" }))
    // A session folder that is itself a desk outranks $DESK and the saved binding on every host; any other folder does not.
    assert.equal(copilot({ DESK: crew }, crew), deskStartupDirection({ root: crew, source: "host-project" }))
    assert.equal(copilot({ DESK: solo }, crew), deskStartupDirection({ root: crew, source: "host-project" }))
    assert.equal(copilot({ DESK: solo }, codeRepo), deskStartupDirection({ root: solo, source: "env:DESK" }))
    assert.equal(copilot({}, crew), deskStartupDirection({ root: crew, source: "host-project" }))
    // An unreadable saved binding is reported as unreadable.
    assert.match(copilot({ DESK_ACTIVATION_CONFIG: malformed }, codeRepo), /root configuration could not be read/u)
    // No session folder at all behaves like an ordinary folder.
    assert.equal(copilot({}, undefined), deskStartupDirection({ root: fallback, source: "home_fallback" }))
  })
})

test("the Copilot first-prompt boot is allowed only where the root resolves to a usable desk, the way the startup line resolves it", () => {
  withSandbox(({ env, fallback, crew, codeRepo, malformed, home }) => {
    const bootRoot = (extra, sessionFolder) => copilotBootRoot({ env: { ...env, ...extra }, sessionFolder, homeDir: env.HOME })
    // A desk folder, and an ordinary folder that falls back to the home desk, resolve.
    assert.equal(bootRoot({}, crew), crew)
    assert.equal(bootRoot({}, codeRepo), fallback)
    // No desk anywhere (the fallback is gone and nothing is bound) is setup mode: nothing to boot.
    removeTreeSync(fallback)
    assert.equal(bootRoot({}, codeRepo), null)
    assert.equal(bootRoot({}, undefined), null)
    assert.equal(bootRoot({}, crew), crew)
    // A saved binding to a desk makes any folder resolve; one to a desk that has gone, or one that cannot be read, gives no boot.
    const binding = path.join(home, "binding.json")
    writeFileSync(binding, JSON.stringify({ schema_version: 1, desk: { root: crew } }))
    assert.equal(bootRoot({ DESK_ACTIVATION_CONFIG: binding }, codeRepo), crew)
    const moved = path.join(home, "moved.json")
    writeFileSync(moved, JSON.stringify({ schema_version: 1, desk: { root: path.join(home, "moved") } }))
    assert.equal(bootRoot({ DESK_ACTIVATION_CONFIG: moved }, codeRepo), null)
    assert.equal(bootRoot({ DESK_ACTIVATION_CONFIG: malformed }, codeRepo), null)
    // Claude resolves through the project folder the host names.
    assert.equal(claudeBootRoot({ env: { ...env, CLAUDE_PROJECT_DIR: crew }, homeDir: env.HOME }), crew)
  })
})

test("resolve-desk-root --startup-line prints the Claude line, where the server also takes the project folder", () => {
  withSandbox(({ env, fallback, crew, malformed }) => {
    const line = (extra) => execFileSync(process.execPath, [script, "--startup-line"], { encoding: "utf8", env: { ...env, ...extra } })
    assert.equal(line({}), deskStartupDirection({ root: fallback, source: "home_fallback" }))
    assert.equal(line({ CLAUDE_PROJECT_DIR: crew }), deskStartupDirection({ root: crew, source: "host-project" }))
    assert.match(line({ DESK_ACTIVATION_CONFIG: malformed }), /root configuration could not be read/u)
    removeTreeSync(fallback)
    assert.equal(line({}), deskStartupDirection(null))
  })
})

test("root CLI preserves its JSON and root-only contracts with missing or malformed bindings", () => {
  withSandbox(({ env, fallback, malformed }) => {
    const run = (args, extra = {}) => execFileSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      env: { ...env, NODE_OPTIONS: process.env.NODE_OPTIONS, NODE_PATH: process.env.NODE_PATH, ...extra },
    })
    assert.equal(run(["--root-only"]), fallback)
    assert.equal(JSON.parse(run([])).root, fallback)
    assert.match(run(["--startup-line"]), /Desk startup:/u)
    const bad = JSON.parse(run([], { DESK_ACTIVATION_CONFIG: malformed }))
    assert.equal(bad.root, null)
    assert.deepEqual(bad.tried, [])
    assert.match(bad.error, /JSON/)
    removeTreeSync(fallback)
    assert.equal(run(["--root-only"]), "")
    const missing = JSON.parse(run([]))
    assert.equal(missing.root, null)
    assert.ok(missing.tried.length > 0)
  })
})

test("Desk running from an Agency session that loads the ms-desk overlay still names ~/ms-desk; without the overlay it does not", async () => {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "desk-agency-session-")))
  try {
    const home = path.join(scratch, "home")
    for (const desk of ["ms-desk", "desk"]) for (const part of ["_meta", "_archive"]) mkdirSync(path.join(home, desk, part), { recursive: true })
    // Desk's own resolver modules, copied where Agency copies the plugin for one session.
    const load = async (container, overlays) => {
      const util = path.join(scratch, container, "desk", "mcp", "src", "util")
      mkdirSync(util, { recursive: true })
      for (const file of ["paths.js", "desk-owner.js", "folder-problem.js", "startup-direction.js", "redact.js", "agency-session.cjs"]) copyFileSync(path.join(mcpRoot, "src", "util", file), path.join(util, file))
      mkdirSync(path.join(util, "..", "factory"), { recursive: true })
      copyFileSync(path.join(mcpRoot, "src", "factory", "credential.js"), path.join(util, "..", "factory", "credential.js"))
      mkdirSync(path.join(util, "..", "desk"), { recursive: true })
      for (const file of ["crew-roster.js", "machine-desks.js"]) copyFileSync(path.join(mcpRoot, "src", "desk", file), path.join(util, "..", "desk", file))
      writeFileSync(path.join(scratch, container, "desk", "mcp", "package.json"), JSON.stringify({ type: "module" }))
      for (const overlay of overlays) {
        mkdirSync(path.join(scratch, container, overlay), { recursive: true })
        writeFileSync(path.join(scratch, container, overlay, "plugin.json"), JSON.stringify({ name: overlay }))
      }
      return import(pathToFileURL(path.join(util, "startup-direction.js")).href)
    }
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home }
    const withOverlay = await load("agency-plugin-Zx9.p101", ["ms-desk"])
    assert.equal(
      withOverlay.copilotStartupDirection({ env, homeDir: home }),
      withOverlay.deskStartupDirection({ root: path.join(home, "ms-desk"), source: "overlay_home_fallback" }),
    )
    assert.ok(withOverlay.START.includes(`Desk's plugin folder is ${path.join(scratch, "agency-plugin-Zx9.p101", "desk")}.`), "each copy names its own plugin folder")
    const plain = await load("agency-plugin-Yw8.p102", [])
    assert.equal(
      plain.copilotStartupDirection({ env, homeDir: home }),
      plain.deskStartupDirection({ root: path.join(home, "desk"), source: "home_fallback" }),
    )
  } finally {
    removeTreeSync(scratch)
  }
})

test("the startup line says Desk runs the boot, names the plugin folder, and never gives a command to run", () => {
  const line = deskStartupDirection({ root: "/desks/one", source: "env:DESK" })
  assert.match(line, /Desk runs the session boot itself, so there is nothing for you to run: its result \(headed `Desk boot`\) is in your context or comes with your next message or your first Desk tool reply\. Until it arrives, say nothing about the desk's state\./u)
  assert.ok(line.includes(`Desk's plugin folder is ${START.match(/plugin folder is (.+?)\. The boot's/u)[1]}.`))
  assert.ok(path.isAbsolute(START.match(/plugin folder is (.+?)\. The boot's/u)[1]))
  assert.match(line, STAND_DOWN)
  assert.doesNotMatch(line, /session-boot|run `node|--task/u, "no script for the agent to run")
  assert.match(DESK_SETUP_DIRECTION, /no boot ran/u)
  assert.match(DESK_SETUP_DIRECTION, STAND_DOWN)
  assert.doesNotMatch(DESK_SETUP_DIRECTION, /session-boot|run the boot/u)
  assert.doesNotMatch(line, /Desk boot pre-checks:/u, "a hook with no pre-check line never mentions one")
})

test("the stand-down rule keeps a child with a bounded brief out of the boot's instructions", () => {
  assert.match(BOOT_STAND_DOWN, STAND_DOWN)
  assert.equal(START.endsWith(BOOT_STAND_DOWN) || START.includes(BOOT_STAND_DOWN), true)
})

test("starting a session inside a non-desk Git repository emits a gentle home-repo nudge, and stays silent in home desks, non-repos, headless/child sessions, or opt-out", () => {
  withSandbox(({ env, home, fallback, solo, crew, codeRepo }) => {
    // Turn codeRepo into a real Git repository (normal clone) plus a nested subfolder.
    mkdirSync(path.join(codeRepo, ".git"), { recursive: true })
    const nested = path.join(codeRepo, "packages", "app")
    mkdirSync(nested, { recursive: true })

    // Case A: bound via fallback / env:DESK / activation-config while opened in a non-desk Git repo -> gentle nudge.
    const fromFallback = copilotStartupDirection({ env, sessionFolder: codeRepo, homeDir: home })
    assert.match(fromFallback, /^Desk startup: \$DESK is .* \(a home-folder fallback\)\./u)
    assert.match(fromFallback, /Desk home repo: this session opened in code repository code-repo, not your home desk \(desk \(~\/desk\)\)\./u)
    assert.match(fromFallback, /starting everyday sessions from your home desk keeps its AGENTS\.md, skills, and cross-repo context loaded automatically/u)
    assert.match(fromFallback, /DESK_HOME_REPO_NUDGE=0/u)

    // Nested directory inside the code repo still resolves the repo name from its Git root.
    const fromNested = copilotStartupDirection({ env, sessionFolder: nested, homeDir: home })
    assert.match(fromNested, /code repository code-repo/u)

    // Claude gets the exact same nudge via CLAUDE_PROJECT_DIR.
    const fromClaude = execFileSync(process.execPath, [script, "--startup-line"], {
      encoding: "utf8",
      env: { ...env, CLAUDE_PROJECT_DIR: codeRepo },
    })
    assert.equal(fromClaude, fromFallback)

    // Windows-shaped env with USERPROFILE (no HOME, no explicit homeDir) and default os.homedir fallback both resolve cleanly.
    const fromUserProfile = copilotStartupDirection({
      env: { PATH: process.env.PATH, USERPROFILE: home },
      sessionFolder: codeRepo,
    })
    assert.match(fromUserProfile, /Desk home repo: this session opened in code repository code-repo, not your home desk \(desk \(~\/desk\)\)\./u)
    const fromOsHome = copilotStartupDirection({
      env: { PATH: process.env.PATH, DESK: solo },
      sessionFolder: codeRepo,
    })
    assert.match(fromOsHome, /Desk home repo: this session opened in code repository code-repo/u)

    // Bound desk matching registry entry deduplicates and uses registry name; >4 desks truncates with "+N more"; paths at ~ and outside home format properly.
    const extraDesks = ["d1", "d2", "d3", "d4"].map((name) => {
      const dir = path.join(home, name)
      mkdirSync(path.join(dir, "_meta"), { recursive: true })
      return { name, dir }
    })
    const reg = path.join(home, "reg.md")
    writeFileSync(
      reg,
      [
        "# Desks",
        "",
        "| desk | local path | repo |",
        "|---|---|---|",
        `| **primary** | \`${fallback}\` | \`acme/primary\` |`,
        `| **home-root** | \`${home}\` | \`acme/home-root\` |`,
        `| **outside** | \`${solo}\` | \`acme/outside\` |`,
        ...extraDesks.map((d) => `| **${d.name}** | \`${d.dir}\` | \`acme/${d.name}\` |`),
        "",
      ].join("\n"),
    )
    const many = copilotStartupDirection({ env: { ...env, DESK_REGISTRY: reg }, sessionFolder: codeRepo, homeDir: home })
    assert.match(many, /primary \(~\/desk\), home-root \(~\), outside \(.*, \+3 more\)/u)

    // Non-existent homeDir still formats paths outside home without crashing.
    const missingHome = path.join(home, "missing-home-dir")
    const fromMissingHome = copilotStartupDirection({ env: { ...env, DESK: solo }, sessionFolder: codeRepo, homeDir: missingHome })
    assert.match(fromMissingHome, /Desk home repo: this session opened in code repository code-repo/u)

    // Happy path: opening inside the solo desk, Crew workspace, a Crew subfolder, or a desk worktree emits ZERO nudge.
    mkdirSync(path.join(solo, ".git"), { recursive: true })
    mkdirSync(path.join(crew, ".git"), { recursive: true })
    const crewSub = path.join(crew, "desks", "alex")
    mkdirSync(crewSub, { recursive: true })
    const deskWorktree = path.join(home, "desk-wt")
    mkdirSync(path.join(deskWorktree, "_meta"), { recursive: true })
    mkdirSync(path.join(deskWorktree, "_archive"), { recursive: true })
    writeFileSync(path.join(deskWorktree, ".git"), `gitdir: ${path.join(solo, ".git", "worktrees", "desk-wt")}\n`)
    for (const homeDirCase of [fallback, solo, crew, crewSub, deskWorktree]) {
      assert.doesNotMatch(copilotStartupDirection({ env, sessionFolder: homeDirCase, homeDir: home }), /Desk home repo:/u)
    }

    // Ordinary non-Git directory and blank sessionFolder emit ZERO nudge.
    const scratchDir = path.join(home, "scratch")
    mkdirSync(scratchDir, { recursive: true })
    assert.doesNotMatch(copilotStartupDirection({ env, sessionFolder: scratchDir, homeDir: home }), /Desk home repo:/u)
    assert.doesNotMatch(copilotStartupDirection({ env, sessionFolder: "   ", homeDir: home }), /Desk home repo:/u)

    // Non-muting, null, and malformed _meta/desk.json keep the nudge active; "0" flags also keep it active; unavailable binding skips nudge.
    assert.doesNotMatch(copilotStartupDirection({ env: { ...env, DESK: path.join(home, "moved-away") }, sessionFolder: codeRepo, homeDir: home }), /Desk home repo:/u)
    writeFileSync(path.join(fallback, "_meta", "desk.json"), JSON.stringify({ repo_owners: ["acme"] }))
    assert.match(copilotStartupDirection({ env: { ...env, DESK_FACTORY_HEADLESS: "0", DESK_READ_ONLY_CHILD: "0" }, sessionFolder: codeRepo, homeDir: home }), /Desk home repo:/u)
    writeFileSync(path.join(fallback, "_meta", "desk.json"), "null")
    assert.match(copilotStartupDirection({ env, sessionFolder: codeRepo, homeDir: home }), /Desk home repo:/u)
    writeFileSync(path.join(fallback, "_meta", "desk.json"), "{invalid")
    assert.match(copilotStartupDirection({ env, sessionFolder: codeRepo, homeDir: home }), /Desk home repo:/u)

    // Opt-out via env var, untrimmed headless/read-only child flags (matching headless-flag.cjs), or _meta/desk.json.
    for (const mutedEnv of [
      { ...env, DESK_HOME_REPO_NUDGE: "0" },
      { ...env, DESK_FACTORY_HEADLESS: "1" },
      { ...env, DESK_FACTORY_HEADLESS: " 0 " },
      { ...env, DESK_READ_ONLY_CHILD: "1" },
      { ...env, DESK_READ_ONLY_CHILD: " " },
    ]) {
      assert.doesNotMatch(copilotStartupDirection({ env: mutedEnv, sessionFolder: codeRepo, homeDir: home }), /Desk home repo:/u)
    }
    writeFileSync(path.join(fallback, "_meta", "desk.json"), JSON.stringify({ home_repo_nudge: false }))
    assert.doesNotMatch(copilotStartupDirection({ env, sessionFolder: codeRepo, homeDir: home }), /Desk home repo:/u)
  })
})

test("a Crew-only operator opening a code repository is pointed to their registered home desk instead of setup mode, even when the nudge is muted", () => {
  withSandbox(({ env, home, fallback, crew, codeRepo }) => {
    removeTreeSync(fallback)
    mkdirSync(path.join(codeRepo, ".git"), { recursive: true })

    // Truly brand-new user with zero registered desks still gets DESK_SETUP_DIRECTION.
    assert.equal(copilotStartupDirection({ env, sessionFolder: codeRepo, homeDir: home }), DESK_SETUP_DIRECTION)

    // Once a Crew workspace is registered in the machine registry, opening a code repo points home instead of setup mode.
    const registry = path.join(home, "registry.md")
    writeFileSync(registry, `# Desks\n\n| crew | local path | repo |\n|---|---|---|\n| **team-home** | \`${crew}\` | \`acme/team-home\` |\n`)
    const withCrew = copilotStartupDirection({ env: { ...env, DESK_REGISTRY: registry }, sessionFolder: codeRepo, homeDir: home })
    assert.match(withCrew, /^Desk startup: this session opened in code repository code-repo, so no desk bound automatically, but you already have a registered home desk on this machine \(team-home \(/u)
    assert.match(withCrew, /do not run desk:first-run-bootstrap to create another desk/u)
    assert.match(withCrew, STAND_DOWN)
    assert.doesNotMatch(withCrew, /no desk is bound yet/u)

    // Permission bits don't stop root, and Windows ignores them.
    if (process.platform !== "win32" && process.getuid() !== 0) {
      const locked = path.join(codeRepo, "vendor")
      mkdirSync(locked)
      chmodSync(locked, 0)
      try {
        const line = copilotStartupDirection({ env: { ...env, DESK_REGISTRY: registry }, sessionFolder: locked, homeDir: home })
        assert.ok(line.includes(`Allow access to the project folder ${locked},`), line)
      } finally {
        chmodSync(locked, 0o700)
      }
    }

    // Silencing the nudge on a Crew-only machine still suppresses DESK_SETUP_DIRECTION rather than pushing first-run-bootstrap.
    for (const mutedEnv of [
      { ...env, DESK_REGISTRY: registry, DESK_HOME_REPO_NUDGE: "0" },
      { ...env, DESK_REGISTRY: registry, DESK_READ_ONLY_CHILD: "1" },
    ]) {
      const quiet = copilotStartupDirection({ env: mutedEnv, sessionFolder: codeRepo, homeDir: home })
      assert.match(quiet, /^Desk startup: no desk is bound in code repository code-repo \(registered home desk on this machine: team-home \(/u)
      assert.match(quiet, /do not run desk:first-run-bootstrap/u)
      assert.match(quiet, STAND_DOWN)
      assert.doesNotMatch(quiet, /setup mode/u)
    }
    writeFileSync(path.join(crew, "_meta", "desk.json"), JSON.stringify({ home_repo_nudge: false }))
    const quietByConfig = copilotStartupDirection({ env: { ...env, DESK_REGISTRY: registry }, sessionFolder: codeRepo, homeDir: home })
    assert.match(quietByConfig, /^Desk startup: no desk is bound in code repository code-repo/u)
    assert.doesNotMatch(quietByConfig, /setup mode/u)
  })
})

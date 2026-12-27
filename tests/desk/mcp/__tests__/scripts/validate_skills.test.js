import { strict as assert } from "node:assert"
import { test } from "node:test"
import { createRequire } from "node:module"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const repoRoot = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))
const require = createRequire(import.meta.url)
const validator = require(path.join(repoRoot, "scripts", "validate-skills.cjs"))

const expectedSkillNames = [
  "autopilot",
  "deep-research",
  "inch-worm",
  "stay-in-turn",
  "visual-qa-dogfood",
  "watchdog-mode",
  "work-doer",
  "work-ideator",
  "work-merger",
  "work-planner",
]

const requiredPackageScripts = {
  "activation:support-matrix:generate": "node ../../../tools/desk-build/scripts/generate-support-matrix.js",
  "activation:copilot-bundle:generate": "node ../../../tools/desk-build/scripts/generate-copilot-bundle.js",
  "runtime:deps-pack:build": "node scripts/build-runtime-deps-pack.js",
  "runtime:deps-pack:verify": "node scripts/verify-runtime-deps-pack.js",
}

function writeText(root, relativePath, content) {
  const filePath = path.join(root, relativePath)
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, "utf8")
}

function writeJson(root, relativePath, value) {
  writeText(root, relativePath, `${JSON.stringify(value, null, 2)}\n`)
}

function removePath(root, relativePath) {
  removeTreeSync(path.join(root, relativePath))
}

function skillBody(name) {
  return `---\nname: ${name}\ndescription: fixture skill\n---\n# ${name}\n`
}

function createFixtureRepo(root) {
  writeJson(root, "manifest.json", {
    skills: expectedSkillNames.map((name) => ({
      name,
      path: `skills/${name}/SKILL.md`,
      description: `${name} fixture`,
      tags: ["fixture"],
    })),
  })

  for (const name of expectedSkillNames) {
    writeText(root, `skills/${name}/SKILL.md`, skillBody(name))
    writeText(root, `plugins/work-suite/skills/${name}/SKILL.md`, skillBody(name))
  }
  writeText(
    root,
    "plugins/plain-language/skills/plain-language/SKILL.md",
    skillBody("plain-language"),
  )

  writeText(root, "plugins/no-host-metadata/README.md", "fixture\n")
  writeJson(root, "plugins/desk/.claude-plugin/plugin.json", {
    name: "desk",
    version: "1.7.3",
  })
  writeJson(root, "plugins/work-suite/.claude-plugin/plugin.json", {
    name: "work-suite",
    version: "1.4.9",
  })
  writeJson(root, ".claude-plugin/marketplace.json", {
    plugins: [
      { name: "ignored", version: "0.0.0", source: false },
      { name: "desk", version: "1.7.3", source: "plugins/desk" },
    ],
  })
  writeJson(root, "plugins/desk/mcp/package.json", {
    scripts: requiredPackageScripts,
  })
  for (const command of Object.values(requiredPackageScripts)) {
    writeText(
      root,
      path.join("plugins", "desk", "mcp", command.replace(/^node\s+/u, "")),
      "#!/usr/bin/env node\nprocess.exit(0)\n",
    )
  }
}

async function withFixtureRepo(fn) {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "desk-validate-skills-unit-"))
  const fixtureRoot = path.join(tempRoot, "repo")
  try {
    createFixtureRepo(fixtureRoot)
    return await fn(fixtureRoot)
  } finally {
    removeTreeSync(tempRoot)
  }
}

function spawnSequence(statuses, calls = []) {
  const queue = [...statuses]
  return (command, args, options) => {
    calls.push({ command, args, options })
    const next = queue.length > 0 ? queue.shift() : 0
    return typeof next === "object" ? next : { status: next, stdout: "", stderr: "" }
  }
}

function assertThrowsWith(repoMutator, fn, expected) {
  return withFixtureRepo((fixtureRoot) => {
    repoMutator(fixtureRoot)
    assert.throws(() => fn(fixtureRoot), expected)
  })
}

test("validate-skills exports a testable CLI contract and validates a healthy repo", async () => {
  for (const exportName of [
    "readJson",
    "run",
    "runDeskFreshnessChecks",
    "satisfiesVersion",
    "startCli",
    "validateAll",
    "validateDeskMcpPackageScripts",
    "validateManifest",
    "validatePluginMetadata",
  ]) {
    assert.equal(typeof validator[exportName], "function", `${exportName} must be exported`)
  }

  await withFixtureRepo((fixtureRoot) => {
    const calls = []
    validator.validateAll({
      repoRoot: fixtureRoot,
      childStdio: "pipe",
      spawnSync: spawnSequence([0, 0, 0, 0], calls),
    })

    assert.deepEqual(calls.map((call) => call.args.join(" ")), [
      "scripts/test-using-desk-foundation.cjs",
      "scripts/test-git-hygiene-contracts.cjs",
      "scripts/test-desk-host-manifests.cjs",
      "scripts/test-desk-generated-artifacts.cjs",
    ])
    assert.ok(calls.every((call) => call.options.cwd === fixtureRoot))
    assert.deepEqual(
      validator.readJson(path.join(fixtureRoot, "manifest.json")).skills.map((skill) => skill.name),
      expectedSkillNames,
    )

    const stderr = []
    const stdout = []
    assert.equal(
      validator.run({
        repoRoot: fixtureRoot,
        childStdio: "pipe",
        spawnSync: spawnSequence([0, 0, 0, 0]),
        stdout: { write: (text) => stdout.push(text) },
        stderr: { write: (text) => stderr.push(text) },
      }),
      0,
    )
    assert.equal(stdout.join(""), "")
    assert.equal(stderr.join(""), "")
  })
})

test("validateManifest reports every schema and skill-copy failure mode", async () => {
  await assertThrowsWith(
    (root) => writeJson(root, "manifest.json", { skills: {} }),
    (root) => validator.validateManifest({ repoRoot: root }),
    /manifest\.skills must be an array/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, "manifest.json", { skills: [null] }),
    (root) => validator.validateManifest({ repoRoot: root }),
    /every skill entry/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, "manifest.json", { skills: [{ name: " ", path: "skills/x/SKILL.md" }] }),
    (root) => validator.validateManifest({ repoRoot: root }),
    /invalid skill name/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, "manifest.json", {
      skills: [
        { name: "autopilot", path: "skills/autopilot/SKILL.md", description: "a", tags: ["x"] },
        { name: "autopilot", path: "skills/autopilot/SKILL.md", description: "b", tags: ["x"] },
      ],
    }),
    (root) => validator.validateManifest({ repoRoot: root }),
    /duplicate skill name/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, "manifest.json", {
      skills: [{ name: "bad", path: "skills/bad/README.md", description: "bad", tags: ["x"] }],
    }),
    (root) => validator.validateManifest({ repoRoot: root }),
    /path must point at SKILL\.md/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, "manifest.json", {
      skills: [{ name: "missing", path: "skills/missing/SKILL.md", description: "missing", tags: ["x"] }],
    }),
    (root) => validator.validateManifest({ repoRoot: root }),
    /missing skills\/missing\/SKILL\.md/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, "manifest.json", {
      skills: [{ name: "autopilot", path: "skills/autopilot/SKILL.md", description: " ", tags: ["x"] }],
    }),
    (root) => validator.validateManifest({ repoRoot: root }),
    /description is required/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, "manifest.json", {
      skills: [{ name: "autopilot", path: "skills/autopilot/SKILL.md", description: "x", tags: [] }],
    }),
    (root) => validator.validateManifest({ repoRoot: root }),
    /tags must be a non-empty array/u,
  )
  await assertThrowsWith(
    (root) => writeText(root, "skills/autopilot/SKILL.md", "# missing frontmatter\n"),
    (root) => validator.validateManifest({ repoRoot: root }),
    /missing YAML frontmatter/u,
  )
  await assertThrowsWith(
    (root) => writeText(root, "skills/autopilot/SKILL.md", "---\ndescription: no declared name\n---\n# autopilot\n"),
    (root) => validator.validateManifest({ repoRoot: root }),
    /frontmatter name is missing/u,
  )
  await assertThrowsWith(
    (root) => writeText(root, "skills/autopilot/SKILL.md", skillBody("not-autopilot")),
    (root) => validator.validateManifest({ repoRoot: root }),
    /frontmatter name is not-autopilot/u,
  )
})

test("validateManifest treats an absent loose-skill catalog as optional", async () => {
  await withFixtureRepo((root) => {
    removePath(root, "manifest.json")
    const lines = []
    const original = console.log
    console.log = (line) => lines.push(line)
    try {
      assert.doesNotThrow(() => validator.validateManifest({ repoRoot: root }))
    } finally {
      console.log = original
    }
    assert.deepEqual(lines, ["No loose-skill manifest.json; skipped the skill catalog."])
  })
})

test("Desk from the release branch still validates the candidate's hooks and dependencies", async () => {
  await withFixtureRepo((root) => {
    const source = { source: "git-subdir", url: "https://github.com/ourostack/desk.git", path: "plugins/desk", ref: "release" }
    writeJson(root, ".claude-plugin/marketplace.json", { plugins: [{ name: "desk", source }] })
    const validate = () => validator.validatePluginMetadata({ repoRoot: root })
    validate()
    for (const [extras, error] of [
      [{ version: undefined }, /release version/u],
      [{ hooks: "./hooks/hooks.json" }, /duplicate/u],
      [{ dependencies: ["missing"] }, /depends on missing/u],
    ]) {
      writeJson(root, "plugins/desk/.claude-plugin/plugin.json", { name: "desk", version: "1.7.3", ...extras })
      assert.throws(validate, error)
    }
  })
})

test("a refresh must satisfy both the candidate and the Desk users install before it ships", async () => {
  await withFixtureRepo((root) => {
    const desk = (version, range) => ({ name: "desk", version, dependencies: [{ name: "superpowers", version: range }] })
    const stableDesk = desk("3.2.100", "^7.0.1")
    const candidate = desk("3.2.101", "^8.0.1")
    const source = { source: "git-subdir", url: "https://github.com/ourostack/desk.git", path: "plugins/desk", ref: "release" }
    writeJson(root, ".claude-plugin/marketplace.json", { plugins: [
      { name: "desk", source },
      { name: "superpowers", source: "./plugins/superpowers", version: "8.0.1" },
    ] })
    writeJson(root, "plugins/superpowers/.claude-plugin/plugin.json", { name: "superpowers", version: "8.0.1" })
    writeJson(root, "plugins/desk/.claude-plugin/plugin.json", candidate)
    const validate = (stableDesk) => validator.validatePluginMetadata({ repoRoot: root, stableDesk })
    validate()
    assert.throws(() => validate(stableDesk), /stable Desk 3\.2\.100 requires superpowers \^7\.0\.1, but the marketplace ships 8\.0\.1/u)
    validate(candidate)
    writeJson(root, "plugins/desk/.claude-plugin/plugin.json", stableDesk)
    assert.throws(() => validate(candidate), /plugin\.json requires superpowers \^7\.0\.1/u)
  })
})

test("validatePluginMetadata catches host manifest and marketplace drift", async () => {
  await withFixtureRepo((fixtureRoot) => {
    writeJson(fixtureRoot, ".claude-plugin/marketplace.json", {})
    validator.validatePluginMetadata({ repoRoot: fixtureRoot })
  })
  await assertThrowsWith(
    (root) => writeJson(root, ".claude-plugin/marketplace.json", {
      plugins: [{ name: "missing", version: "1.0.0", source: "plugins/missing" }],
    }),
    (root) => validator.validatePluginMetadata({ repoRoot: root }),
    /marketplace source is missing/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, ".claude-plugin/marketplace.json", {
      plugins: [{ name: "desk-wrong", version: "1.7.3", source: "plugins/desk" }],
    }),
    (root) => validator.validatePluginMetadata({ repoRoot: root }),
    /marketplace name does not match/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, ".claude-plugin/marketplace.json", {
      plugins: [{ name: "desk", version: "9.9.9", source: "plugins/desk" }],
    }),
    (root) => validator.validatePluginMetadata({ repoRoot: root }),
    /marketplace version/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, "plugins/desk/.claude-plugin/plugin.json", {
      name: "desk",
      version: "1.7.3",
      hooks: "./hooks/hooks.json",
    }),
    (root) => validator.validatePluginMetadata({ repoRoot: root }),
    /desk: plugins\/desk\/.claude-plugin\/plugin.json must not declare hooks\/hooks.json/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, "plugins/desk/.claude-plugin/plugin.json", {
      name: "desk",
      version: "1.7.3",
      dependencies: ["missing-plugin"],
    }),
    (root) => validator.validatePluginMetadata({ repoRoot: root }),
    /desk: .* depends on missing-plugin, which is not in the marketplace/u,
  )
  await assertThrowsWith(
    (root) => {
      writeJson(root, ".claude-plugin/marketplace.json", {
        plugins: [
          { name: "desk", version: "1.7.3", source: "plugins/desk" },
          { name: "work-suite", version: "1.4.9", source: "plugins/work-suite" },
        ],
      })
      writeJson(root, "plugins/desk/.claude-plugin/plugin.json", {
        name: "desk",
        version: "1.7.3",
        dependencies: [{ name: "work-suite", version: "1.4.8" }],
      })
    },
    (root) => validator.validatePluginMetadata({ repoRoot: root }),
    /desk: .* requires work-suite 1.4.8, but the marketplace ships 1.4.9/u,
  )
})

test("validateSkillDescriptionLimits accepts quoted and folded descriptions and rejects broken skill frontmatter", async () => {
  const skill = "plugins/desk/skills/evidence-discipline/SKILL.md"
  const quiet = (fn) => {
    const original = console.log
    console.log = () => {}
    try { return fn() } finally { console.log = original }
  }
  for (const body of [
    "---\nname: evidence-discipline\ndescription: >-\n  Folded trigger text that stays under the limit.\nlicense: MIT\n---\n# Evidence discipline\n",
    "---\nname: evidence-discipline\ndescription: \"High-risk scenarios: wrappers and warnings\"\n---\n# Evidence discipline\n",
    "---\nname: evidence-discipline\ndescription: 'High-risk scenarios: wrappers and warnings'\n---\n# Evidence discipline\n",
  ]) {
    await withFixtureRepo((root) => {
      writeText(root, skill, body)
      writeText(root, "plugins/desk/skills/notes/README.md", "not a skill\n")
      quiet(() => validator.validateSkillDescriptionLimits({ repoRoot: root }))
    })
  }
  for (const [body, expected] of [
    ["# missing frontmatter\n", /evidence-discipline[\\/]SKILL\.md: missing YAML frontmatter/u],
    ["---\nname: evidence-discipline\n---\n# Evidence discipline\n", /evidence-discipline[\\/]SKILL\.md: frontmatter description is missing/u],
    ["---\nname: evidence-discipline\ndescription: High-risk scenarios: wrappers and warnings\n---\n# Evidence discipline\n", /description inline scalar contains ': '/u],
    [`---\nname: evidence-discipline\ndescription: ${"x".repeat(1025)}\n---\n# Evidence discipline\n`, /evidence-discipline[\\/]SKILL\.md: frontmatter description exceeds 1024 characters/u],
  ]) {
    await assertThrowsWith(
      (root) => writeText(root, skill, body),
      (root) => quiet(() => validator.validateSkillDescriptionLimits({ repoRoot: root })),
      expected,
    )
  }
})

test("validateSkillDescriptionLimits enforces the Agent Skills name, key and optional-field rules", async () => {
  const skill = "plugins/desk/skills/evidence-discipline/SKILL.md"
  const quiet = (fn) => {
    const original = console.log
    console.log = () => {}
    try { return fn() } finally { console.log = original }
  }
  const head = "---\nname: evidence-discipline\ndescription: Use when checking claims.\n"
  for (const extra of [
    "license: MIT\n",
    "compatibility: Needs Node 22 or later.\n",
    "allowed-tools: Read Grep\n",
    "metadata:\n  author: ourostack\n  version: \"1.0\"\n",
  ]) {
    await withFixtureRepo((root) => {
      writeText(root, skill, `${head}${extra}---\n# Evidence\n`)
      quiet(() => validator.validateSkillDescriptionLimits({ repoRoot: root }))
    })
  }
  for (const [body, expected] of [
    [`${head}tags:\n  - worker\n---\n`, /keys outside the Agent Skills spec \(tags\)/u],
    [`${head}user-invocable: true\n---\n`, /outside the Agent Skills spec \(user-invocable\)/u],
    [`${head}compatibility: ${"x".repeat(501)}\n---\n`, /compatibility must be 1 to 500/u],
    [`${head}compatibility: ""\n---\n`, /compatibility must be 1 to 500/u],
    [`${head}metadata:\n  count: 3\n---\n`, /string-to-string pair/u],
    [`${head}metadata: nope\n---\n`, /metadata must be a map/u],
    ["---\nname: Evidence-discipline\ndescription: x\n---\n", /must be lowercase/u],
    ["---\nname: -evidence\ndescription: x\n---\n", /must be lowercase/u],
  ]) {
    await assertThrowsWith(
      (root) => writeText(root, skill, body),
      (root) => quiet(() => validator.validateSkillDescriptionLimits({ repoRoot: root })),
      expected,
    )
  }
  await assertThrowsWith(
    (root) => writeText(root, "plugins/desk/skills/evidence--discipline/SKILL.md", "---\nname: evidence--discipline\ndescription: x\n---\n"),
    (root) => quiet(() => validator.validateSkillDescriptionLimits({ repoRoot: root })),
    /consecutive hyphens/u,
  )
})

test("validateDeskMcpPackageScripts catches missing scripts, command drift, and missing targets", async () => {
  await assertThrowsWith(
    (root) => writeJson(root, "plugins/desk/mcp/package.json", {}),
    (root) => validator.validateDeskMcpPackageScripts({ repoRoot: root }),
    /desk MCP package script activation:support-matrix:generate/u,
  )
  await assertThrowsWith(
    (root) => writeJson(root, "plugins/desk/mcp/package.json", {
      scripts: { ...requiredPackageScripts, "runtime:deps-pack:verify": "node scripts/verify-runtime-deps-pack-stale.js" },
    }),
    (root) => validator.validateDeskMcpPackageScripts({ repoRoot: root }),
    /runtime:deps-pack:verify must be node scripts\/verify-runtime-deps-pack\.js/u,
  )
  await assertThrowsWith(
    (root) => removePath(root, "plugins/desk/mcp/scripts/verify-runtime-deps-pack.js"),
    (root) => validator.validateDeskMcpPackageScripts({ repoRoot: root }),
    /target is missing/u,
  )
  for (const [scriptName, command] of Object.entries(requiredPackageScripts)) {
    await assertThrowsWith(
      (root) => removePath(
        root,
        path.join(
          "plugins",
          "desk",
          "mcp",
          command.replace(/^node\s+/u, ""),
        ),
      ),
      (root) => validator.validateDeskMcpPackageScripts({ repoRoot: root }),
      new RegExp(`${scriptName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} target is missing`, "u"),
    )
  }
})

test("freshness child checks propagate child process failures", async () => {
  await withFixtureRepo((fixtureRoot) => {
    assert.throws(
      () => validator.runDeskFreshnessChecks({
        repoRoot: fixtureRoot,
        childStdio: "pipe",
        spawnSync: spawnSequence([0, 1]),
      }),
      /git-hygiene contract tests failed/u,
    )
    assert.throws(
      () => validator.runDeskFreshnessChecks({
        repoRoot: fixtureRoot,
        childStdio: "pipe",
        spawnSync: spawnSequence([0, 0, 1]),
      }),
      /desk host manifest freshness tests failed/u,
    )
    assert.throws(
      () => validator.runDeskFreshnessChecks({
        repoRoot: fixtureRoot,
        childStdio: "pipe",
        spawnSync: spawnSequence([0, 0, 0, 1]),
      }),
      /desk generated artifact freshness tests failed/u,
    )
    assert.throws(
      () => validator.runDeskFreshnessChecks({
        repoRoot: fixtureRoot,
        childStdio: "pipe",
        spawnSync: spawnSequence([0, {}]),
      }),
      /git-hygiene contract tests failed/u,
    )
    assert.throws(
      () => validator.runDeskFreshnessChecks({
        repoRoot: fixtureRoot,
        childStdio: "pipe",
        spawnSync: spawnSequence([0, 0, {}]),
      }),
      /desk host manifest freshness tests failed/u,
    )
    assert.throws(
      () => validator.runDeskFreshnessChecks({
        repoRoot: fixtureRoot,
        childStdio: "pipe",
        spawnSync: spawnSequence([0, 0, 0, {}]),
      }),
      /desk generated artifact freshness tests failed/u,
    )

  })
})

test("run and startCli expose success, Error, non-Error, and no-op CLI paths", async () => {
  await withFixtureRepo((fixtureRoot) => {
    const errorStderr = []
    assert.equal(
      validator.run({
        repoRoot: fixtureRoot,
        childStdio: "pipe",
        spawnSync: spawnSequence([1]),
        stderr: { write: (text) => errorStderr.push(text) },
      }),
      1,
    )
    assert.match(errorStderr.join(""), /using-desk foundation contract tests failed/u)

    const stringStderr = []
    assert.equal(
      validator.run({
        validateAllFn: () => {
          throw "plain failure"
        },
        stderr: { write: (text) => stringStderr.push(text) },
      }),
      1,
    )
    assert.equal(stringStderr.join(""), "plain failure\n")
  })

  assert.equal(validator.startCli({ isMain: false }), null)
  const exitCodes = []
  assert.equal(
    validator.startCli({
      isMain: true,
      runFn: () => 3,
      setExitCode: (code) => exitCodes.push(code),
    }),
    3,
  )
  assert.deepEqual(exitCodes, [3])

  const previousExitCode = process.exitCode
  try {
    assert.equal(validator.startCli({ isMain: true, runFn: () => 0 }), 0)
    assert.equal(process.exitCode, 0)
  } finally {
    process.exitCode = previousExitCode
  }
})

test("validatePluginMetadata accepts marketplace dependencies with matching or omitted pins", async () => {
  await withFixtureRepo(async (root) => {
    writeJson(root, ".claude-plugin/marketplace.json", {
      plugins: [
        { name: "desk", version: "1.7.3", source: "plugins/desk" },
        { name: "work-suite", version: "1.4.9", source: "plugins/work-suite" },
      ],
    })
    writeJson(root, "plugins/desk/.claude-plugin/plugin.json", {
      name: "desk",
      version: "1.7.3",
      hooks: "./hooks/extra-hooks.json",
      dependencies: ["work-suite", { name: "work-suite" }, { name: "work-suite", version: "1.4.9" }],
    })
    assert.doesNotThrow(() => validator.validatePluginMetadata({ repoRoot: root }))
  })
})

test("validatePluginMetadata admits caret ranges the marketplace version satisfies", async () => {
  for (const [shipped, required, ok] of [
    ["6.3.0", "^6.3.0", true],
    ["6.4.1", "^6.3.0", true],
    ["7.0.0", "^6.3.0", false],
    ["6.2.9", "^6.3.0", false],
    ["0.2.2", "^0.2.2", true],
    ["0.2.9", "^0.2.2", true],
    ["0.3.0", "^0.2.2", false],
    ["0.0.3", "^0.0.3", true],
    ["0.0.4", "^0.0.3", false],
    // Prereleases follow npm semver: a prerelease floor admits later prereleases of the same version and every
    // release in range; any other prerelease is admitted only when the floor names that same version.
    ["1.0.0-alpha.2", "^1.0.0-alpha.2", true],
    ["1.0.0-alpha.3", "^1.0.0-alpha.2", true],
    ["1.0.0-alpha.10", "^1.0.0-alpha.9", true],
    ["1.0.0-beta", "^1.0.0-alpha.2", true],
    ["1.0.0-alpha.1", "^1.0.0-alpha.2", false],
    ["1.0.0-alpha", "^1.0.0-alpha.2", false],
    ["1.0.0-alpha.2.1", "^1.0.0-alpha.2", true],
    ["1.0.0-alpha.2", "^1.0.0-beta", false],
    ["1.0.0", "^1.0.0-alpha.2", true],
    ["1.4.0", "^1.0.0-alpha.2", true],
    ["1.1.0-alpha.1", "^1.0.0-alpha.2", false],
    ["2.0.0-alpha.1", "^1.0.0-alpha.2", false],
    ["2.0.0", "^1.0.0-alpha.2", false],
    ["6.4.0-alpha.1", "^6.3.0", false],
    ["0.2.3-rc.1", "^0.2.2", false],
    ["0.2.2", "^0.2.2-alpha.1", true],
    ["0.2.9", "^0.2.2-alpha.1", true],
    ["0.3.0", "^0.2.2-alpha.1", false],
    ["0.0.3", "^0.0.3-alpha.1", true],
    ["0.0.4", "^0.0.3-alpha.1", false],
    ["1.0.0", "^not-a-version", false],
    ["not-a-version", "^1.0.0", false],
  ]) {
    assert.equal(validator.satisfiesVersion(shipped, required), ok, `${shipped} vs ${required}`)
  }
  await withFixtureRepo(async (root) => {
    writeJson(root, ".claude-plugin/marketplace.json", {
      plugins: [
        { name: "desk", version: "1.7.3", source: "plugins/desk" },
        { name: "work-suite", version: "1.4.9", source: "plugins/work-suite" },
      ],
    })
    writeJson(root, "plugins/desk/.claude-plugin/plugin.json", {
      name: "desk",
      version: "1.7.3",
      dependencies: [{ name: "work-suite", version: "^1.4.0" }],
    })
    assert.doesNotThrow(() => validator.validatePluginMetadata({ repoRoot: root }))
    writeJson(root, "plugins/desk/.claude-plugin/plugin.json", {
      name: "desk",
      version: "1.7.3",
      dependencies: [{ name: "work-suite", version: "^2.0.0" }],
    })
    assert.throws(
      () => validator.validatePluginMetadata({ repoRoot: root }),
      /desk: .* requires work-suite \^2\.0\.0, but the marketplace ships 1\.4\.9/u,
    )
  })
})

// Run from a dedicated release root containing install/ (the exact release checkout).
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

const plugin = resolve("install/plugins/desk")
const mcp = `${plugin}/mcp`
const read = file => readFileSync(file, "utf8")
const version = JSON.parse(read(`${plugin}/.claude-plugin/plugin.json`)).version
const pins = {
  "3.2.1654": "fcc5fd82238ab928c9a41d21d2af0955bbd418fb",
  "3.2.1655": "20553d7b6ec628ee85fa4e2f7421b769d432d276",
}
const head = execFileSync("git", ["-C", "install", "rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim()
assert.equal(head, pins[version])
const deps = ["@modelcontextprotocol/sdk/server/index.js", "gray-matter", "unicode-case-folding", "@adraffy/ens-normalize"]
const packed = `${mcp}/artifacts/runtime-deps/1.4.0-alpha.6/any-any-node-any/465a2804aa5f912d228fcd7d8141960f3a3f7dc6acdbb4f42a9a790394271cb4`
const pack = createHash("sha256").update(readFileSync(`${packed}/runtime-deps.tgz`)).digest("hex")
assert.equal(pack, read(`${packed}/runtime-deps.sha256`).split(" ")[0])
execFileSync(process.execPath, ["--input-type=module", "-e", `
  for (const name of ${JSON.stringify(deps)}) {
    if (!import.meta.resolve(name).startsWith(new URL("node_modules/", import.meta.url).href)) throw Error(name)
    await import(name)
  }
`], { cwd: mcp, timeout: 10000 })
const receipt = { version, head, node: process.version, arch: process.arch, platform: process.platform, pack, deps }
const run = mkdtempSync(resolve("tmp/run-"))
console.log("Desk", version, head, process.version, "runtime", pack)
const output = resolve(process.argv[2])
mkdirSync(output)
writeFileSync(`${output}/release.json`, JSON.stringify(receipt, null, 2) + "\n")

const both = ["plainfinish", "plainduplicate", "finish", "duplicate", "incomplete", "offsitefinish",
  "offsiteduplicate", "offsiteincomplete", "untagged", "partial", "binary", "recheck", "rename"]
const suite = ["wake-named", "wake-claim", "wake-shared", "wake-mixed", "wake-solo", ...["single", "org"].flatMap(mode => both.map(item => `${mode}-${item}`)),
  "org-criticduplicate", "org-criticincomplete"]
for (const test of process.argv.length > 3 ? process.argv.slice(3) : suite) {
  assert(suite.includes(test))
  const caseDir = `${run}/${test}`
  mkdirSync(caseDir)
  for (const child of ["home", "tmp", "desk", "bin"]) mkdirSync(`${caseDir}/${child}`)
  for (const tool of ["node", "git", "sh", "env"]) {
    const path = execFileSync("/usr/bin/which", [tool], { encoding: "utf8", timeout: 5000 }).trim()
    symlinkSync(realpathSync(path), `${caseDir}/bin/${tool}`)
  }
  const driver = test.startsWith("wake") ? "wake.mjs" : "launch.mjs"
  for (const file of [driver, "offline.mjs"]) copyFileSync(new URL(file, import.meta.url), `${caseDir}/${file}`)
  const env = {
    PATH: `${caseDir}/bin`, HOME: `${caseDir}/home`, TMPDIR: `${caseDir}/tmp`,
    DESK: `${caseDir}/desk`, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    COPILOT_HOME: `${caseDir}/home/.copilot`, XDG_STATE_HOME: `${caseDir}/home/state`,
    DESK_COPILOT_CLI: `${caseDir}/offline.mjs`, LANG: "C.UTF-8",
  }
  console.log(`${version} ${test}`)
  execFileSync(process.execPath, [driver, mcp, test, output, version], {
    cwd: caseDir, env, stdio: "inherit", timeout: 45000,
  })
}

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const root = new URL("../../../../../", import.meta.url)

function checkVersions(lockfile, minimums) {
  const { packages } = JSON.parse(readFileSync(new URL(lockfile, root), "utf8"))
  for (const [name, minimum] of Object.entries(minimums)) {
    const matches = Object.entries(packages).filter(([path]) => path.endsWith(`/node_modules/${name}`) || path === `node_modules/${name}`)
    assert.ok(matches.length, `${name} must be present in ${lockfile}`)
    for (const [path, { version }] of matches) {
      const actual = version.split(".").map(Number)
      assert.ok(actual.every(Number.isInteger) && actual.length === 3 &&
        (actual[0] > minimum[0] || actual[0] === minimum[0] && (actual[1] > minimum[1] || actual[1] === minimum[1] && actual[2] >= minimum[2])),
      `${lockfile}: ${path} resolves to ${version}`)
    }
  }
}

test("coverage tooling resolves patched glob", () => {
  checkVersions("plugins/desk/mcp/package-lock.json", { glob: [15, 0, 14] })
})

test("coverage tooling resolves patched minimatch", () => {
  checkVersions("plugins/desk/mcp/package-lock.json", { minimatch: [11, 0, 25] })
})

test("hosted tooling resolves patched ws", () => {
  checkVersions("hosted/open/package-lock.json", { ws: [8, 23, 4] })
})

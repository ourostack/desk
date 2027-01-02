import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

const repository = fileURLToPath(new URL("../../../../..", import.meta.url))

// Catch direct extraction from a module-relative file URL, not HTTP routes.
// Aliases of URL objects are outside this source guard's scope.
function fileUrlPathnames(source) {
  const code = source.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/gu,
    match => match.startsWith("/") ? match.replace(/[^\n]/gu, " ") : '""',
  )
  const direct = /new\s+URL\s*\(\s*(?:[^();]*,\s*)?import\s*\.\s*meta\s*\.\s*url\s*\)\s*\.\s*pathname\b/gu
  return [...code.matchAll(direct)]
    .filter(match => !/new\s+URL\s*\([^()]*\)\s*\.\s*pathname\s*===\s*$/u.test(code.slice(0, match.index)))
    .map(match => code.slice(0, match.index).split("\n").length)
}

test("tracked scripts and tests never extract pathname from module-relative file URLs", () => {
  const result = spawnSync("git", ["grep", "-l", "-z", "-F", "pathname", "--", "*.js", "*.mjs", "*.cjs", "*.ts", "*.tsx"], { cwd: repository, encoding: "utf8" })
  assert.ok(result.status === 0 || result.status === 1, result.error?.message ?? result.stderr)
  const files = result.stdout.split("\0").filter(Boolean)
  const offenders = files.flatMap(file =>
    fileUrlPathnames(readFileSync(path.join(repository, file), "utf8")).map(line => `${file}:${line}`),
  )
  assert.deepEqual(offenders, [], "use fileURLToPath(new URL(..., import.meta.url)) for local file paths")
})

test("the guard catches direct file URL paths, including multiline and absolute module URLs", () => {
  for (const source of [
    'spawnSync(node, [new URL("./judge.mjs", import.meta.url).pathname])',
    'const root = new URL(import.meta.url).pathname',
    'const file = new URL(\n "../package-lock.json",\n import.meta.url\n).pathname',
    'path.dirname(new URL(import.meta.url).pathname)',
  ]) assert.equal(fileUrlPathnames(source).length, 1, source)
  for (const source of [
    'fileURLToPath(new URL("./judge.mjs", import.meta.url))',
    'new URL(request.url, "https://example.com").pathname',
    'new URL(value).pathname === new URL(import.meta.url).pathname',
    '// new URL(import.meta.url).pathname',
    '/* new URL(import.meta.url).pathname */',
    '"new URL(import.meta.url).pathname"',
  ]) assert.deepEqual(fileUrlPathnames(source), [], source)
})

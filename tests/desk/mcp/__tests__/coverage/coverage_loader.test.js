import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, readdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { removeTreeSync } from "../_remove_tree.js"

test("a changed file is instrumented once for a whole coverage run, and any other module is left alone", async (t) => {
  const cwd = await mkTempRoot("desk-coverage-loader-")
  const reportDir = path.join(cwd, "report")
  mkdirSync(reportDir)
  writeFileSync(path.join(cwd, "changed.js"), "")
  const outer = process.env.NYC_CONFIG
  const from = process.cwd()
  t.after(() => { process.chdir(from); if (outer === undefined) delete process.env.NYC_CONFIG; else process.env.NYC_CONFIG = outer })
  // The coverage run's own folder, where Babel finds its plugins.
  process.chdir(fileURLToPath(new URL("../../../../../plugins/desk/mcp/", import.meta.url)))
  process.env.NYC_CONFIG = JSON.stringify({ cwd, include: ["changed*.js", "exact.js"], exclude: [], extension: [".js"], excludeNodeModules: true, reportDir: "report" })
  const { load } = await import("../../../../../tools/desk-build/coverage/loader.js")
  const configured = process.env.NYC_CONFIG
  delete process.env.NYC_CONFIG
  const { load: unconfigured } = await import("../../../../../tools/desk-build/coverage/loader.js?unconfigured")
  process.env.NYC_CONFIG = configured
  const url = pathToFileURL(path.join(cwd, "changed.js")).href
  const read = (source, target = url, format = "module") => load(target, { format }, async () => ({ format, source: Buffer.from(source) }))
  const text = "export const answer = 42\n"

  const first = await read(text)
  assert.match(first.source, /__coverage__/u)
  const [kept, ...others] = readdirSync(reportDir)
  assert.deepEqual(others, [], "no temporary file is left")
  writeFileSync(path.join(reportDir, kept), "the kept copy")
  assert.deepEqual(await read(text, `${url}?fresh=1`), { format: "module", source: "the kept copy" })
  assert.match((await read("export const answer = 43\n")).source, /43/u, "a changed text is instrumented again")
  assert.match((await read(text, pathToFileURL(path.join(cwd, "exact.js")).href)).source, /__coverage__/u, "a file named without a pattern is measured too")

  for (const [target, format] of [[pathToFileURL(path.join(cwd, "other.js")).href, "module"], ["data:text/javascript,1", "module"], [url, "commonjs"]]) {
    assert.equal(String((await read(text, target, format)).source), text)
  }

  assert.equal((await unconfigured(url, { format: "module" }, async () => ({ source: text }))).source, text, "the nyc process itself measures nothing")

  removeTreeSync(reportDir)
  assert.match((await read(text)).source, /__coverage__/u, "a process that outlives the run still loads the file")
})

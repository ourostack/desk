// Instruments each changed file once per coverage run. The maintained loader has no cache, so every process a test starts would
// instrument every changed file it imports again: about 4 s of CPU for each process when a pull request changes 27,000 lines.
import { createHash } from "node:crypto"
import { globSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const require = createRequire(new URL("../../../plugins/desk/mcp/package.json", import.meta.url))
// nyc itself runs with this loader too, before it has set its configuration for the processes it measures.
const { cwd, include, reportDir } = JSON.parse(process.env.NYC_CONFIG ?? '{"include":[]}')
const measured = new Set(include.flatMap((file) => (file.includes("*") ? globSync(file, { cwd }) : file)).map((file) => path.resolve(cwd, file)))

export async function load(url, context, nextLoad) {
  if (context.format !== "module" || !url.startsWith("file:") || !measured.has(fileURLToPath(url))) return nextLoad(url, context)
  const { format, source } = await nextLoad(url, context)
  const file = path.resolve(cwd, reportDir, `${createHash("sha256").update(fileURLToPath(url)).update("\0").update(source).digest("hex")}.js`)
  try {
    return { format, source: readFileSync(file, "utf8") }
  } catch {
    // Not instrumented yet in this run.
  }
  const { load: instrument } = await import(pathToFileURL(require.resolve("@istanbuljs/esm-loader-hook")).href)
  const instrumented = await instrument(url, context, async () => ({ format, source }))
  try {
    writeFileSync(`${file}.${process.pid}`, instrumented.source)
    renameSync(`${file}.${process.pid}`, file)
  } catch {
    // A process that outlives the run finds the folder gone, and nobody is left to read a copy.
  }
  return instrumented
}

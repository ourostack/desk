// Loaded before a test file that the coverage shards run in parts (suite-shards.mjs, `inParts`): this process registers only its own parts' share of the
// file's top-level tests. They are dealt out by position, so every test runs in exactly one part. Hooks run in every part, and tests inside a test or
// suite go with it. The split needs top-level tests that don't rely on an earlier one having run.
import { realpathSync } from "node:fs"
import { registerHooks } from "node:module"

const wrapper = new URL("./file-part-test.mjs", import.meta.url).href
const worker = process.argv[1]
const isSplit = () => {
  try {
    return Object.hasOwn(JSON.parse(process.env.DESK_TEST_FILE_PARTS ?? "{}"), realpathSync(worker))
  } catch {
    return false
  }
}

// Only the test file's own process: `node --test` and the processes a test starts see the whole of "node:test".
if (worker && process.env.NODE_TEST_CONTEXT && isSplit()) {
  registerHooks({
    resolve(specifier, context, next) {
      return specifier === "node:test" && context.parentURL !== wrapper && context.conditions.includes("import")
        ? { url: wrapper, format: "module", shortCircuit: true }
        : next(specifier, context)
    },
  })
}

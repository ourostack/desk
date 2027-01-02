// "node:test" as a file that runs in parts sees it; file-part.mjs puts it in place.
import { AsyncLocalStorage } from "node:async_hooks"
import { realpathSync } from "node:fs"
import nodeTest from "node:test"

const { parts, of } = JSON.parse(process.env.DESK_TEST_FILE_PARTS)[realpathSync(process.argv[1])]
const inside = new AsyncLocalStorage()
let position = 0

const dealt = (register) => Object.assign((...args) => {
  if (inside.getStore()) return register(...args)
  const part = (position++ % of) + 1
  return parts.includes(part) ? inside.run(true, () => register(...args)) : Promise.resolve()
}, register)

export * from "node:test"
export const test = dealt(nodeTest.test)
export const it = dealt(nodeTest.it)
export const describe = dealt(nodeTest.describe)
export const suite = dealt(nodeTest.suite)
export default Object.assign(test, { test, it, describe, suite })

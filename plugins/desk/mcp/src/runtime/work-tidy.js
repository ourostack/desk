// `serve` starts this file as a process of its own, so it waits for none of it.
import { tidyFolders } from "./work-folders.js"

process.once("message", async ({ config, open }) => {
  for (const ended of ["disconnect", "error"]) process.once(ended, () => process.exit())
  await tidyFolders({ config, env: process.env, open: new Set(open), log: (line) => process.send(line) })
  process.disconnect()
})

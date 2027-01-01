// nyc's `require` setting loads this before nyc itself. nyc loads itself into every thread, and Node 22 cannot `require` an ES module on the thread that runs
// module.register() loaders: it throws "The resolveSync() method is not implemented". Packages such as glob 15 offer `require` an ES
// module through the "module-sync" condition, so on that thread nyc's packages are loaded here first, by their CommonJS builds, and
// nyc and the instrumenter then find them in the module cache. The hook goes away again because it would break `import` there.
const { registerHooks } = require("node:module")
const path = require("node:path")
const { isInternalThread } = require("node:worker_threads")

if (isInternalThread) {
  const hook = registerHooks({
    resolve: (specifier, context, nextResolve) =>
      nextResolve(specifier, { ...context, conditions: [...context.conditions].filter((condition) => condition !== "module-sync") }),
  })
  try {
    // NODE_PATH names the installation this run measures with; a test that clears it gets Desk's own.
    const installations = [...(process.env.NODE_PATH ?? "").split(path.delimiter).filter(Boolean), path.resolve(__dirname, "../../../plugins/desk/mcp")]
    require(require.resolve("nyc", { paths: installations }))
  } finally {
    hook.deregister()
  }
}

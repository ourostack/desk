"use strict";

// One scratch folder per run of the harness tests, in the temp folder and marked with the run's process. A stopped run leaves nothing
// in the checkout, and the next run of the tests or of skill-evals.cjs removes what it left (ourostack/desk#4374).

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { removeWithRetry } = require("../plugins/desk/mcp/src/util/remove-retry.js");
const { markScratch, removeAbandoned, removeMarked } = require("./skill-evals-scratch.cjs");

function openScratch(checkout) {
  // The tests are synchronous and the clean-up is not, so it runs in its own process.
  const cleared = spawnSync(process.execPath, [__filename], { stdio: "inherit" });
  if (cleared.status !== 0) throw new Error("Could not clear what stopped test runs left in the temp folder. The error is above.");
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-eval-tests-")));
  const mkdtempSync = fs.mkdtempSync;
  const inside = (target) => [path.resolve(checkout), fs.realpathSync(checkout)].some((base) => path.resolve(target).startsWith(`${base}${path.sep}`));
  fs.mkdtempSync = (prefix, ...rest) => {
    if (inside(prefix)) throw new Error(`Test folder ${prefix}* would be made inside the checkout, where a stopped run leaves it as untracked files. Make it with scratch.make("${path.basename(prefix)}").`);
    return mkdtempSync(prefix, ...rest);
  };
  const remove = () => {
    fs.mkdtempSync = mkdtempSync;
    removeWithRetry(directory, { recursive: true, force: true, remove: removeMarked });
  };
  try {
    if (inside(directory)) throw new Error(`The temp folder ${os.tmpdir()} is inside the checkout. Set TMPDIR to a folder outside it.`);
    markScratch(directory, false);
  } catch (error) {
    remove();
    throw error;
  }
  return { directory, make: (prefix) => fs.mkdtempSync(path.join(directory, prefix)), remove };
}

module.exports = { openScratch };

if (require.main === module) {
  removeAbandoned(os.tmpdir(), {
    stop: require("./skill-evals-run.cjs").stopAbandoned,
    removeIsolated: require("./skill-evals-isolation.cjs").removeShared,
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

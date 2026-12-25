"use strict";

const fs = require("node:fs");
const { removeWithRetry } = require("../plugins/desk/mcp/src/util/remove-retry.js");

// Remove cases promptly, but never spend another case's runtime budget waiting out a busy file.
function suiteScratch(root) {
  const deferred = new Set();
  function removeCase(directory) {
    try {
      fs.rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      if (!error.syscall) throw error;
      deferred.add(directory);
    }
  }
  function removeRemaining(directory, options) {
    for (const child of deferred) {
      fs.rmSync(child, options);
      deferred.delete(child);
    }
    fs.rmSync(directory, options);
  }
  function removeSuite() {
    // One retry budget for the entire suite, not a fresh budget at every level of a recursive fs.rm.
    try {
      removeWithRetry(root, { recursive: true, force: true, remove: removeRemaining });
    } catch (error) {
      // A final filesystem refusal leaves scratch in the temp folder, not a failed evaluation.
      if (!error.syscall) throw error;
    }
  }
  return { removeCase, removeSuite };
}

module.exports = { suiteScratch };

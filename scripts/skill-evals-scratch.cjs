"use strict";

const fs = require("node:fs");

// Windows can briefly refuse a removal even after a child exits. Use Node's async retries;
// a final refusal still leaves scratch in the temporary folder without changing the verdict.
function removeTree(directory) {
  return new Promise((resolve) => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }, resolve));
}

module.exports = { removeTree };

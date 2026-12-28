"use strict";

// Prints the GitHub runners a hosted eval run uses and the suites each one gets, as JSON for the workflow's job matrix:
// `node scripts/eval-machines.cjs <macos|linux|suite> <folder the suites are read from> <suite>...`. With `suite`, each suite decides: a
// Mac when it says `"machine": "macos"`, Linux otherwise.

const fs = require("node:fs");
const path = require("node:path");

const systems = { macos: "macos-latest", linux: "ubuntu-latest" };

function machineOf(suite, root) {
  const file = path.resolve(root, suite.endsWith(".json") ? suite : path.join("evals", `${suite}.json`));
  // A suite that isn't there has no say, and the preview has already reported it. Nor has `--changed`: the run stops and names a suite in it
  // that needs a Mac.
  return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).machine === "macos" ? "macos" : "linux";
}

function evalMachines(choice, root, suites) {
  const chosen = new Map();
  for (const suite of suites) {
    const os = systems[choice === "suite" ? machineOf(suite, root) : choice];
    if (os === undefined) throw new Error(`choose macos, linux or suite, not ${choice}`);
    chosen.set(os, [...(chosen.get(os) ?? []), suite]);
  }
  return [...chosen].map(([os, list]) => ({ os, suites: list.join(" ") }));
}

if (require.main === module) {
  const [choice, root, ...suites] = process.argv.slice(2);
  process.stdout.write(`${JSON.stringify(evalMachines(choice, root, suites))}\n`);
}

module.exports = { evalMachines };

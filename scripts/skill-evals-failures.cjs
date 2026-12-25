"use strict";

// Reads a `--keep` directory of judged results and prints every failed check as the case, the check id and the judge's
// reason. A public CI runner never uploads a transcript, so this is how a red isolated run is read from the log alone.

const fs = require("node:fs");
const path = require("node:path");

/** Every failed check across the judged results in `keepDir`: `{ case, check, evidence }`, case then check order. */
function failures(keepDir) {
  const found = [];
  for (const name of fs.readdirSync(keepDir)) {
    if (!name.endsWith(".json")) continue;
    let judged;
    try {
      judged = JSON.parse(fs.readFileSync(path.join(keepDir, name), "utf8"));
    } catch {
      continue;
    }
    if (typeof judged?.case !== "string" || !Array.isArray(judged.checks)) continue;
    for (const check of judged.checks) {
      if (check?.passed === false) found.push({ case: judged.case, check: String(check.id), evidence: String(check.evidence ?? "") });
    }
  }
  return found.sort((a, b) => `${a.case}\n${a.check}`.localeCompare(`${b.case}\n${b.check}`));
}

/* istanbul ignore next -- the command entry: tests call failures() directly. */
if (require.main === module) {
  const keepDir = process.argv[2];
  if (!keepDir || !fs.existsSync(keepDir)) {
    console.error("usage: node scripts/skill-evals-failures.cjs <keep-directory>");
    process.exitCode = 1;
  } else {
    const found = failures(keepDir);
    for (const failure of found) console.log(`FAILED ${failure.case} / ${failure.check}: ${failure.evidence}`);
    if (found.length === 0) console.log("No failed checks in the kept results.");
  }
}

module.exports = { failures };

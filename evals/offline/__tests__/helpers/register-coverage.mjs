import { register } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMigrationDetectChild } from "../../../../tools/desk-build/coverage/detect-child.js";

const repository = fileURLToPath(new URL("../../../../", import.meta.url));
// A migration Detect child runs under a fixed production budget and stays uninstrumented; the predicate is shared with the gate's data-URL registration.
const detectChild = isMigrationDetectChild(process.argv, process.env);
const option = `--import=${import.meta.url}`;
if (!detectChild && !(process.env.NODE_OPTIONS || "").includes(option)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ""} ${option}`.trim();
if (!detectChild) register(new URL("../../../../tools/desk-build/coverage/loader.js", import.meta.url));
if (!detectChild) register(new URL("./coverage-format.mjs", import.meta.url), {
  data: { urls: ["src/agent/validators.ts", "src/context/scoped-read.ts", "src/types.ts"].map(filename => pathToFileURL(path.join(repository, "evals/offline/vendor/gauntlet", filename)).href) },
});

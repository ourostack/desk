#!/usr/bin/env node

// Prints how many coverage shards the measured test times need and which of them share a machine, as step outputs for desk-mcp-tests.yml. It always counts the offline tests, which only some changes run.

import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { coverageMachines, inParts, loadDurations } from "../../../.github/scripts/suite-shards.mjs"
import { collectCoverageTestFiles } from "../coverage/runner.js"

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const files = collectCoverageTestFiles({ repoRoot: path.resolve(toolRoot, "..", ".."), offline: { selected: true } })
const table = loadDurations(path.join(toolRoot, "config", "coverage-shards.json"))
console.log(coverageMachines(inParts(files, table), table, { pullRequest: process.env.GITHUB_EVENT_NAME === "pull_request" }))

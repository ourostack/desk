#!/usr/bin/env node
// The entry point of `work`: `node run.mjs work <ready|serve|run> ...`. See work.js and docs/work.md.
import { runWorkCli } from "./work.js"

const argv = process.argv.slice(2)
process.exitCode = await runWorkCli({ argv: argv[0] === "work" ? argv.slice(1) : argv, script: process.argv[1] })

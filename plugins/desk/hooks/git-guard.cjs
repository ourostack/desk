#!/usr/bin/env node
"use strict";

// Runs the newest Desk release on disk when this session started on an older one (lib/current-release.cjs).
if (require("./lib/current-release.cjs").delegate(__filename)) return;

// PreToolUse / PostToolUse git guard: shows a note for force pushes to open PR branches (or unknown PR status) and when
// `git add -A` stages symlinks or `node_modules` paths. The logic is in `lib/git-guard.cjs`.
require("./lib/git-guard.cjs").main();

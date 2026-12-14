#!/usr/bin/env node
"use strict";

// Runs the newest Desk release on disk when this session started on an older one (lib/current-release.cjs).
if (require("./lib/current-release.cjs").delegate(__filename)) return;

// Claude Code PreToolUse: a durable draft written into a host session, plan or memory folder gets a note pointing to the shared desk. The logic is in `lib/durable-files.cjs`.
require("./lib/durable-files.cjs").main("claude");

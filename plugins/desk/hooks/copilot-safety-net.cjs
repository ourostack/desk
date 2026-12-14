"use strict";

// Copilot postToolUse: reminds an unattended/autopilot coordinator once to attach a safety-net automation when parallel
// lanes are running without one, orients agents away from watchdog cadences/prompts and consecutive read-only wakes by
// explaining why and what to use instead, and reconciles attachment and terminal cleanup. The logic is in `lib/safety-net.cjs`.
require("./lib/safety-net.cjs").main();

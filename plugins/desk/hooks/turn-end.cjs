#!/usr/bin/env node
"use strict";

// The turn-end hook hosts register under Stop (Claude) and agentStop (Copilot). Its logic is in `lib/turn-end.cjs`, which tests import by name.
require("./lib/turn-end.cjs").main();

"use strict";

// What every agent is told at its start, because a stopped process can't be brought back: a main session (ourostack/desk#4337), and a child agent,
// whose brief seldom says it when it's written by hand (ourostack/desk#4276). It only informs: Desk doesn't watch commands. `briefRules` in superpowers-context.js has the longer form for generated briefs.
const SHARED_COMPUTER_RULE = "Other agents may be working on this computer. To stop something you started, use the ID your tool gave you for it (a task or shell ID) or its exact process ID. If you have neither, look the process up and check its folder and start time first, because another agent may be running the same command. If you can't tell which is yours, leave it running and say so. Ending processes by name or pattern (`pkill`, `killall`, `taskkill /IM`) stops theirs too. On a Mac, an option after `pkill`'s pattern counts as another pattern, so it matches more, not less.";

module.exports = { SHARED_COMPUTER_RULE };

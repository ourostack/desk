"use strict";

// What every agent is told at its start, because a stopped process can't be brought back: a main session (ourostack/desk#4337), and a child agent,
// whose brief seldom says it when it's written by hand (ourostack/desk#4276). It only informs: Desk doesn't watch commands. `briefRules` in superpowers-context.js has the longer form for generated briefs.
const SHARED_COMPUTER_RULE = "Other agents may be working on this computer. To stop something you started, use its task ID, shell ID or exact process ID. Without one, check a process's folder and start time first, and if you can't tell whose it is, leave it running and say so. Ending processes by name or pattern (`pkill`, `killall`, `taskkill /IM`) stops theirs too, and on a Mac an option after `pkill`'s pattern counts as another pattern.";

module.exports = { SHARED_COMPUTER_RULE };

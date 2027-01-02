"use strict";

// What every agent is told at its start, because a stopped process can't be brought back: a main session (ourostack/desk#4337), and a child agent,
// whose brief seldom says it when it's written by hand (ourostack/desk#4276). It only informs: Desk doesn't watch commands. `briefRules` in superpowers-context.js has the longer form for generated briefs.
const SHARED_COMPUTER_RULE = "Stop your own work by task, shell or exact process ID. Without one, check its folder and start time; if unsure, leave it running and say so. Never stop by name or pattern (`pkill`, `killall`, `taskkill /IM`); on a Mac an option after `pkill`'s pattern counts as another pattern. Before drafting GitHub text, follow PSH-015 (`pr-surface-hygiene`): use a private file or finished stdin; compare full saved text and PR title.";

module.exports = { SHARED_COMPUTER_RULE };

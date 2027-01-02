"use strict";

// A busy computer can start a session's first turn long before it starts Desk's tools, so every startup text that says to call desk_status has this after it.
// It is under mcp/src because the server runs from a copy of that folder without the hooks. hooks/session-start.sh has it word for word; a test compares them.
const TOOLS_LATE = "If you can't find desk_status, it's probably still starting, which can take over an hour on a busy computer: carry on without it and look again later.";

module.exports = { TOOLS_LATE };

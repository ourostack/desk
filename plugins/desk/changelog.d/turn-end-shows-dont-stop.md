**Desk no longer holds an agent's turn open to ask how its task was left.** When a turn ends with the focused task open and nothing recorded, the turn ends, Desk's ledger records it, and the agent sees a note with its next prompt, once.

**Turn endings are recorded again on Claude Code.** Claude Code writes some transcript lines with no timestamp, and Desk gave up at the first one without saying so. It now skips them. When it can't judge an ending, the ledger now says why, and an agent with an open card is told once a session.

**A busy machine no longer loses a session's facts at turn end.** Desk's end hooks gave the host 150 ms to hand over its input and then gave up; they now wait up to a second.

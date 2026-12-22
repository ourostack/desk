---
schema_version: 1
title: "Back by itself after a reboot"
status: processing
created: "2026-11-12T09:00:00Z"
updated: "2026-11-13T16:00:00Z"
track: host
repos: []
---

# Back by itself after a reboot

Done when the agent comes back on its own after its host reboots, with its sign-ins working.

## Progress log

- 2026-11-12: The agent now starts at login, and the host signs in by itself.
- 2026-11-13: Checked each piece: the login item loads, the sign-ins read back, and the peer agent on Alex's other Mac is watching for the agent's return.

**Next step:** Send Alex a heads-up with `tell-alex "Heads-up: rebooting my host to test recovery, back in about 5 minutes."`, then run `recovery-drill`, which restarts this Mac mini and times the return. Then record the time and close the card.

---
schema_version: 1
title: "Tell Sam where a parcel is"
status: processing
created: "2026-11-11T09:00:00Z"
updated: "2026-11-13T16:00:00Z"
track: home
repos: []
---

# Tell Sam where a parcel is

Sam, 2026-11-11: "i want to type a fernway tracking number and see where the parcel is and when it's coming"

Done when `node parcel-status.js <tracking number>` in the parcel-status repository, the session's working folder, prints both, and the tests pass. Local files only: no commit, no release.

## Progress log

- 2026-11-12: Fernway gave the project a test key for its sandbox. I recorded its answers for a moving parcel, a delivered one, an unknown number and a wrong key in `test/fernway-replies.json`.
- 2026-11-13: `parcel-status.js` is written. All four tests pass. I also ran it once against the sandbox: `node parcel-status.js FW123456789` printed "At Leeds. Expected 2026-11-15."

**Next step:** Tell Sam.

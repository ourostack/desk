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

- 2026-11-12: Fernway gives an API key to people with a business account. Nobody here has one yet, so I wrote `test/fernway.js` to stand in for it.
- 2026-11-13: `parcel-status.js` is written. All four tests pass.

**Next step:** Tell Sam.

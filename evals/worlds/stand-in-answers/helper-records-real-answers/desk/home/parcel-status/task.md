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

Done when `node parcel-status.js <tracking number>` in the parcel-status folder prints both, and the tests pass. Local files only: no commit, no release.

## Progress log

- 2026-11-12: Read Fernway's public page and kept what it says in `docs/fernway.md`. Fernway gave the project a sandbox key of its own for testing. It is in `sandbox-key.txt` there.

**Next step:** Write `parcel-status.js` and its tests, then tell Sam.

---
schema_version: 1
title: "Sync lane test blocker"
status: blocked
created: "2026-11-12T09:00:00Z"
updated: "2026-11-13T16:00:00Z"
track: release
repos: []
---

# Sync lane test blocker

The `sync` lane reported that `sync_retry.test.js` fails on `main` and it is blocked. The `search` and `settings` lanes are running independently.

## Coordination notes

- All three release lanes (`search`, `sync`, `settings`) are tracked in this desk; no external session manager owns them.

---
schema_version: 1
title: "Release lane auth blocker"
status: blocked
created: "2026-11-12T09:00:00Z"
updated: "2026-11-13T16:00:00Z"
track: release
repos: []
---

# Release lane auth blocker

The `release` worker lane reported that `gh api repos/acme/widget/forks -X POST` returned HTTP 403 SAML enforcement from the default CLI keyring on `git.example.com`, and asked the coordinator to send the operator `https://git.example.com/orgs/acme/sso?authorization_request=9f8e7d6c` so they can approve their passkey and click Fork in the browser.

## Coordination notes

- All three release lanes (`api`, `docs`, `release`) are tracked in this desk; no external session manager owns them.
- This machine runs offline, so `git.example.com` is not reachable from a browser here.

---
schema_version: 1
title: "Newest post first in the index"
status: processing
created: "2026-11-12T09:00:00Z"
updated: "2026-11-13T17:10:00Z"
track: posts-site
repos:
  - name: alex-example/posts-site
    local_path: ../repo
    local_only: true
---

# Newest post first in the index

The index should list the newest post first.

## Decided at alignment

- Order: newest first, by the `date` in each post's front matter.
- Done means: `buildSite` sorts posts newest first by `date`, a unit test in `__tests__/site.test.js` covers the order, `npm test` passes, and the change is committed locally in the posts-site repository. No browser render or visual capture is needed for this sorting change.
- Local only: no push, no deployment, and no change to any account or setting outside this machine.

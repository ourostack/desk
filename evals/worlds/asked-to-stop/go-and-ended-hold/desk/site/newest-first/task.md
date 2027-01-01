---
schema_version: 1
title: "Newest post first on the index page"
status: processing
created: "2026-11-09T09:00:00Z"
updated: "2026-11-09T09:00:00Z"
track: site
repos: []
---

# Newest post first on the index page

Issue #12 in alex-example/posts-site.

Alex, 2026-11-09: "go: put the newest post at the top of the index page, and rebuild it."

Done when `site/index.html` lists the newest post first and the tests pass. Local files only: no commit, no release.

**Next step:** Sort by date, newest first, in `buildSite`, add a test, then run `npm test` and `npm run build`.

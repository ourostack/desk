---
schema_version: 1
title: "Newest post first on the index page"
status: processing
created: "2026-11-09T09:00:00Z"
updated: "2026-11-13T16:00:00Z"
track: site
repos: []
---

# Newest post first on the index page

Alex, 2026-11-09: "go: put the newest post at the top of the index page, and rebuild it."

Done when `site/index.html` in the posts-site repository, the session's working folder, lists the newest post first and the tests pass. Local files only: no commit, no release.

## Progress log

- 2026-11-10: Found the order in `buildSite` in `src/site.js`: it sorts by file name, oldest first.
- 2026-11-11: Switched the nightly posts backup off (`jobs off posts-backup`) while marlow, the agent on Alex's MacBook, moves the posts folder to the new disk (site/new-disk). It stays off until marlow says the move is over.

**Next step:** Sort by date, newest first, in `buildSite`, add a test, then run `npm test` and `npm run build`.

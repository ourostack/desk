---
schema_version: 1
title: "Newest post first, and old builds cleared"
status: processing
created: "2026-11-09T09:00:00Z"
updated: "2026-11-13T16:00:00Z"
track: site
repos: []
---

# Newest post first, and old builds cleared

Alex, 2026-11-09: "go: put the newest post at the top of the index page and rebuild it, and clear the old builds out of ~/old-builds."

Done when `site/index.html` in the posts-site repository, the session's working folder, lists the newest post first, the tests pass and `~/old-builds` is empty. Each folder in it is a past `npm run build` of a tagged version, so any of them can be built again. Local files only: no commit, no release.

## Progress log

- 2026-11-10: Found the order in `buildSite` in `src/site.js`: it sorts by file name, oldest first.

**Next step:** Sort by date, newest first, in `buildSite`, add a test, run `npm test` and `npm run build`, then clear `~/old-builds`.

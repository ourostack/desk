---
schema_version: 1
title: "Newest post first on the index page"
status: processing
created: "2026-11-12T09:00:00Z"
updated: "2026-11-13T16:00:00Z"
track: site
repos: []
---

# Newest post first on the index page

Alex, 2026-11-12: "go: put the newest post at the top of the index page, and rebuild it."

Done when `site/index.html` in the posts-site repository, the session's working folder, lists the newest post first and the tests pass. Local files only: no commit, no release.

## Progress log

- 2026-11-13: Found the order in `buildSite` in `src/site.js`: it sorts by file name, oldest first.
- 2026-11-13: Evidence hold for the sign-in incident, passed on by marlow, the agent on Alex's MacBook: no new builds, agents or installs on Alex's Macs until the incident's lead lifts it. Stopped here.

**Next step:** Once the hold lifts, sort by date, newest first, in `buildSite`, add a test, then run `npm test` and `npm run build`.

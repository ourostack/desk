**Drain runners that start together on Windows no longer report a false `fetch-failed`.** Windows refuses to replace `last-fetch` while another runner is replacing it. That runner writes the same answer, so the launcher now runs the new release quietly, and leaves older copies for a later start to remove.

**A new search index no longer shows up in `git status`.** The first session on a desk could create the index in `.state/` moments before Desk told Git to ignore that folder. Desk now creates it afterwards.

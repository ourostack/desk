### Desk MCP commit timeouts and diagnostics

- Pass `commitIndexPaths`'s full commit budget through to its internal Git calls and give `desk_save` tidy commits the same 60 s budget, so loaded machines do not cut off individual steps at 10 s while budget remains.
- Retry timed-out read-only Git queries in `git-stage.js` once with triple timeout outside budgeted commits, skip spawning detached `post-commit` hooks when no hook is installed, reuse the memoized `ls-tree` read across `budgeted` commits, and answer absent partial-clone/promisor config from `.git` files.
- Report the underlying error, signal, or exit status on `commitPaths` failures that exit without stderr instead of leaving `commit.reason` blank.

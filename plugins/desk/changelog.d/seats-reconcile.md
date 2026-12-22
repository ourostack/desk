`drains launch` no longer uses leases. Any host can run it at any time: it leaves a seat alone when its GitHub issue is assigned to someone else or its pull request has another author, or when a session has shown new activity on it in the last 10 minutes, and starts every other seat that is missing. `--desk` and `--repo` take Git URLs, so hosts launch from the same repositories, and a mission's `work` field names the issue or pull request. The `drains leases` commands, `drains rehearse` and the `lease` setting in `schedules.json` are gone. See [Keep the work moving](docs/keep-the-work-moving.md).

Improvement-card claims no longer expire or limit a machine to one. `improvement_next` offers open cards first, then the card claimed longest ago, with `taken_before` naming who took it. A crashed process no longer blocks the next one until its lock file ages out.

The one-time desk tidy no longer takes a 30-minute claim. Its report lists uncommitted changes, so a second session sees a tidy in progress and leaves it alone.

Factory flushes, drain polls and acks, the drains launcher, the push worker, startup and the plugin refresh no longer take turns behind lock files. Each looks at what is already there, so two at once do the work once and neither waits.

The one-time tidy is put off only when a person says not now. When Git is mid-merge or no person resolves, session start says so from what it sees at that moment.

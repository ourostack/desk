**An issue no longer leaves [`work`](docs/work.md#what-is-ready)'s line unnoticed because a card mentions it.** When a save gives a card an open issue, `task_create` and `task_update` say so in `issue_note`, with the `Waits for` line that leaves the issue in line for an agent of its own.

Fewer cards keep an issue from getting an agent. A card does so only while it is `processing` or `validating`, and not for an issue that one of its steps waits for. If you paused a card to stop work on an issue it names, label that issue `blocked` too.

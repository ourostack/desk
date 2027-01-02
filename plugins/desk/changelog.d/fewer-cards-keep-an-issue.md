
**Fewer cards keep an issue out of [`work`](docs/work.md#what-is-ready)'s line.** A card does so only while it is `processing` or `validating`, and not for an issue that one of its steps waits for, unless that step depends on the one that names the issue. If you paused a card to stop work on an issue it names, label that issue `blocked` too.

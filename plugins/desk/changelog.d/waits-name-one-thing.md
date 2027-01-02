An issue whose worker has gone is offered again even if the claim says it waits, or if somebody pushed to its branch or edited the claim after it had run out. See [issue drains](docs/issue-drains.md).

- **A claim that has run out stays run out until somebody claims again.** Before, a later push or a new time in its text brought it back, so a worker who pushed to the pull request could be told that the old claim was live. Workers are told to renew before two hours pass without a push.
- **From 18:00 UTC on 3 January 2027, a wait keeps another worker's claim only while it names one thing that can still happen,** and moving its time needs a new line that says what was checked. Before, any `Look again by:` time in a claim kept the issue out until somebody took the line away.
- **A wait written before then ends two hours after its time.** One that gave no time still keeps the issue out until somebody takes it away.

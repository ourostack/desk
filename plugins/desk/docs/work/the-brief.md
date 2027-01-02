# The brief an agent gets

The brief names the work.

Each run gets its own file, readable only by your user, which goes with the [folder of finished work](../work.md#folders-of-finished-work). Keep checkouts inside that folder: `work` won't put a brief in a Git checkout.

`serve` keeps the card's name and the reason for starting off the command line.

In `open` and in an `agent` command with `{brief}`, `{id}` gives the `card-…` folder name too. If an agent takes only `{id}`, it gets the instruction to read the brief for a card and the usual `owner/repo#number` for an issue or pull request.

When starting `run` by hand, remember that arguments you supply, including the id and `--reason`, are visible on the command line.

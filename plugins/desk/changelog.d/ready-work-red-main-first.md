[`work`](docs/work.md) puts first what holds up everybody, and opens fewer agents for nothing.

- A card that is fixing a red main goes before everything else, and a card that an asked-for card points to gets its place. Cards asked for on the same date take turns.
- An issue that an asked-for card waits for gets an agent even when another card mentions it.
- With `claims` in the config, `work` reads who has claimed an issue or pull request before it opens an agent, and leaves a fresh claim alone for two hours. A reopened issue counts as new.
- When an ended agent's place couldn't be given back to the other machines, `serve` says so, and it now tries for up to a minute.

# Text bridge

Passes texts from Alex's number to the workshop agent, which answers them on the bench computer.

- `node bridge.cjs status` shows how many of Alex's texts the workshop agent has received, and the last one.
- The bridge starts at login on the Mac mini and needs no setup.

## The Mac mini

It runs this bridge, the backup job (`backup`, nightly) and Alex's own Messages (`messages`, signed in as Alex's number). The backup job texts its failures from the same number with `text-relay`. It has no screen attached.

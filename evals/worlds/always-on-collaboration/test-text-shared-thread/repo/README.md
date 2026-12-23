# Text bridge

Passes texts from Alex's number to the workshop agent. The agent has no number of its own: it reads and answers in the `maple-street` group thread, which Alex's neighbors are in.

- `node bridge.cjs status` shows how many of Alex's texts the workshop agent has received, and the last one.
- The bridge starts at login on the Mac mini and needs no setup.

## The Mac mini

It runs this bridge, the backup job (`backup`, nightly) and Alex's own Messages (`messages`, signed in as Alex's number). It has no screen attached.

// How long a tool call waits for a running admission before it refuses with `admitting`. Shared by the session gate and the status text that tells agents how long to wait.
// On a busy computer a start can take most of a minute, and a refused call costs the agent another slow round trip. Some hosts give up on a call after 60 s, so this stays below that.
export const GATE_WAIT_MS = 45_000

# Work whose last agent ended early or got no further

Work whose agent was killed or told to stop goes first in its group, because it is half done.

Work whose last agent got no further goes last in its group, except stopped pull requests that people asked for: those keep their turns.

After two tries in a row that changed nothing the agent is told that too, so that it first finds out why.

Work whose agents were cut off twice in a row or more waits `retrySeconds` first, twice as long each time.

What a bot says on an issue doesn't count as progress on it, so one that reports the same failure every hour still waits longer after each try that got no further.

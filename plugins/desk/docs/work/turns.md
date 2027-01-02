# Work with a stopped pull request takes turns

Among what was asked for, work with a stopped pull request takes turns with the rest: one agent for what stopped, then one for the others. So neither keeps the other waiting, however much of it there is.

Of what stopped, the one left longest goes first, counted from the last commit on its pull request or saved branch, or from when its last agent on this machine ended if that is later.

An agent that had nothing to do doesn't use up a turn.

Each machine keeps its own turns, and what stopped goes first when `serve` starts and in what `ready` prints.

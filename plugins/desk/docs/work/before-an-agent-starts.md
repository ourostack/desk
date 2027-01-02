# What is checked before an agent starts

Before starting an agent, `run` reads the published card again.

For an issue it reads the issue, its labels, comments and what it waits for again after claiming it. If another machine renewed the wait, the issue is closed or GitHub can't be read, `run` starts no agent and gives back the claim. If it can't give it back, it says so and names the worker.

Work with nothing to do waits until `serve` has read GitHub again, or until its card changes. So does an issue or pull request that another machine's agent has had since `serve` last read GitHub.

Your own command after `--` still runs without this check.

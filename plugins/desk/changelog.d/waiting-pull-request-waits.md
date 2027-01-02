**`work` no longer opens an agent for a pull request that waits for another one.** A pull request without an issue, labelled `waiting`, now waits for what its description or comments name, as an issue does. Until now a conflict on it got an agent each time, even after an earlier one had written that a newer pull request replaces it. A conflict on a pull request set to merge itself still gets an agent when its wait is only a time.

`work serve` also no longer looks every second while something waits for a pull request or issue without naming a time.

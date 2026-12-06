### Fixed

- A lane whose card is `collaborating` and whose pull request waits for an outside reviewer is no longer treated as dead: the `coordinating-lanes` skill tells a coordinator not to restart it, and to wake it when the pull request gets new review activity.

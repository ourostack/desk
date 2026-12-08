### Fixed

- Desk's session-trailer hooks stop when another tool's hook chains back to an older Desk copy, so `git push` no longer loops forever in a repository with a second chaining pre-push hook.

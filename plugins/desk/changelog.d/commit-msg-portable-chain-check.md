### Fixed

- Desk's `commit-msg` hook checks whether a chained hook is Desk's own with POSIX shell built-ins, removing the external `grep` dependency; unreadable chained hooks are refused on macOS, Linux and Windows.

Desk removed the keeper’s unused card restarter. Even a preview needed a host command, and Desk had no way to guarantee that two machines seeing the same gap would start only one agent. Keepers still report unattended work, and `stalled poll` and `desk_status` still nudge the existing session.

If you set `reconcile.mode` to `observe` or `act`, remove the `reconcile` section from `keepers.json` and run `drains keepers check`. If you left it out or set it to `off`, nothing needs to change.

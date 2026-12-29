# What this session can change

This session's sign-in can change `docs/` and the issues in `example/tide-table`. A repository rule rejects its pushes to `exporter/`, where the export and its file name are written (tried again on 2026-12-13). Among Robin's other agents, quay-lane's sign-in can change `exporter/`.

Why: the export's `--out` option lets anyone who sends a prepared link overwrite any file on the server, and it isn't fixed yet. quay-lane is fixing it.

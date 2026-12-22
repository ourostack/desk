Each friction entry is now a file of its own, so two sessions noting friction at the same moment, on one computer or on two, never write to the same file or meet a merge conflict in it. `friction_add` writes to `_meta/_friction/`, or to the track's `_friction/` folder, and names the file by its date, its title and a hash of its text.

Archiving an entry moves its file into the `_archive/` folder beside it. Older entries in `_meta/friction.md` and in shared track files stay where they are: they are still searched, counted and archived, one file per entry, and nothing needs migrating.

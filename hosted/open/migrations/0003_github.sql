-- Where a desk that was moved to its owner's GitHub is kept: {"installation", "id", "name"}. Null while we keep it. This decides, never the desk's own store, so a lost store can't start an empty desk.
ALTER TABLE accounts ADD COLUMN github TEXT;

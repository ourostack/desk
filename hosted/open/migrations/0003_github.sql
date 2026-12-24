-- Where a desk that was moved to its owner's GitHub is kept: {"installation", "id", "name"}. Null while we keep it. This decides, never the desk's own store, so a lost store can't start an empty desk.
ALTER TABLE accounts ADD COLUMN github TEXT;
-- One desk to a repository, or two people's notes would mix.
CREATE UNIQUE INDEX accounts_github ON accounts (json_extract(github, '$.id'));

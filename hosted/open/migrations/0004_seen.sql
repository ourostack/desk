-- For the job that deletes Ouro sign-ins (src/leaving.js). `seen` holds everyone Microsoft's list of sign-ins has shown, and whether they signed in to another Ouro app; `watched` is the stretch looked at without a gap.
CREATE TABLE seen (person TEXT PRIMARY KEY, elsewhere INTEGER NOT NULL);
CREATE TABLE watched (tenant TEXT PRIMARY KEY, since INTEGER NOT NULL, until INTEGER NOT NULL);
-- Whoever the job couldn't be sure about, so their sign-in was left alone.
CREATE TABLE kept (person TEXT PRIMARY KEY, at INTEGER NOT NULL);
-- Whoever the job deleted in the last 30 days, so it can put them back, and only them. `failed` is when Microsoft last refused to.
CREATE TABLE removed (person TEXT PRIMARY KEY, at INTEGER NOT NULL, failed INTEGER);

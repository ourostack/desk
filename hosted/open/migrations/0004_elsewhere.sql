-- For the job that deletes Ouro sign-ins (src/leaving.js). `elsewhere` holds everyone seen signing in to another Ouro app, and `watched` the stretch that was looked at without a gap. Whoever is older than that stretch goes to `kept` instead of being deleted, because nobody can tell what else they use.
CREATE TABLE elsewhere (person TEXT PRIMARY KEY);
CREATE TABLE watched (tenant TEXT PRIMARY KEY, since INTEGER NOT NULL, until INTEGER NOT NULL);
CREATE TABLE kept (person TEXT PRIMARY KEY, at INTEGER NOT NULL);

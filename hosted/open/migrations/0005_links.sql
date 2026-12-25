-- Private links to a desk that several people keep in one repository. `code` is the SHA-256 of a link's key, so a link can't be read back from here. Each opens desks/<name>/ and _shared/ there, and nothing else.
CREATE TABLE links (code TEXT PRIMARY KEY, account TEXT NOT NULL, name TEXT NOT NULL);
CREATE UNIQUE INDEX links_name ON links (account, name);

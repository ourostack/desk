-- When someone last used Desk, and when this Worker last said it is keeping track, in seconds. ../../infra/connected.mjs reads both before a deploy. Two rows at most, and nothing about who it was.
CREATE TABLE in_use (kind TEXT PRIMARY KEY, at INTEGER NOT NULL);

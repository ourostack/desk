-- When a person last used Desk (kind 'person'), and when each version of this Worker last said that it notes them (kind is the version's id), in seconds. ../../infra/connected.mjs reads both before a deploy. Nothing about who it was.
CREATE TABLE in_use (kind TEXT PRIMARY KEY, at INTEGER NOT NULL);

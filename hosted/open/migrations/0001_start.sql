-- One row for each desk. `created` and `last` are days, which is all "do people come back?" needs.
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  ours INTEGER NOT NULL,
  created TEXT NOT NULL,
  last TEXT NOT NULL,
  saved INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  -- The last commit known to be in the desk's repository. A desk without it was put back to an earlier day.
  sent TEXT,
  signed_out_at INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 0
);

-- The ways someone signs in to a desk. `email` is a keyed code of the address, so it can be compared and never read.
CREATE TABLE ways_in (
  tenant TEXT NOT NULL,
  person TEXT NOT NULL,
  account TEXT NOT NULL,
  email TEXT,
  PRIMARY KEY (tenant, person)
);
CREATE INDEX ways_in_email ON ways_in (email);

CREATE TABLE counts (day TEXT NOT NULL, ours INTEGER NOT NULL, name TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (day, ours, name));
CREATE TABLE limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, ends INTEGER NOT NULL);

-- What Slugger is told, once each. `sent` is 0 until the relay has taken it.
CREATE TABLE news (name TEXT PRIMARY KEY, what TEXT NOT NULL, number INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0);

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
  closed INTEGER NOT NULL DEFAULT 0,
  -- What the people they share with see them as. They choose it when they first share or join.
  name TEXT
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

-- Shared spaces. Each is a desk of its own, kept in the same way. `handle` is what Claude and the address of its page call it.
CREATE TABLE spaces (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  -- Who made it, for good: a person can have made only so many. `keeper` invites and removes people, and passes on when they leave.
  maker TEXT NOT NULL,
  keeper TEXT NOT NULL,
  saved INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  sent TEXT,
  closed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX spaces_maker ON spaces (maker);
CREATE TABLE members (space TEXT NOT NULL, account TEXT NOT NULL, joined INTEGER NOT NULL, PRIMARY KEY (space, account));
CREATE INDEX members_account ON members (account);
-- `code` is a keyed code of what the link holds, so a link can't be read back from here.
-- A used one stays until it ends, so that whoever used it can open the link again and get to the space.
CREATE TABLE invitations (code TEXT PRIMARY KEY, space TEXT NOT NULL, ends INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);

CREATE TABLE counts (day TEXT NOT NULL, ours INTEGER NOT NULL, name TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (day, ours, name));
CREATE TABLE limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, ends INTEGER NOT NULL);

-- What Slugger is told, once each. `sent` is 0 until the relay has taken it.
CREATE TABLE news (name TEXT PRIMARY KEY, what TEXT NOT NULL, number INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0);

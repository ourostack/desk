-- Initial Cloudflare D1 schema for Hosted Desk accounts, invites, bindings, and webhooks.
CREATE TABLE IF NOT EXISTS accounts (
  partition_key TEXT NOT NULL,
  row_key TEXT NOT NULL,
  entity_json TEXT NOT NULL,
  etag TEXT NOT NULL,
  PRIMARY KEY (partition_key, row_key)
);

CREATE TABLE IF NOT EXISTS identities (
  partition_key TEXT NOT NULL,
  row_key TEXT NOT NULL,
  entity_json TEXT NOT NULL,
  etag TEXT NOT NULL,
  PRIMARY KEY (partition_key, row_key)
);

CREATE TABLE IF NOT EXISTS invites (
  partition_key TEXT NOT NULL,
  row_key TEXT NOT NULL,
  entity_json TEXT NOT NULL,
  etag TEXT NOT NULL,
  PRIMARY KEY (partition_key, row_key)
);

CREATE TABLE IF NOT EXISTS bindings (
  partition_key TEXT NOT NULL,
  row_key TEXT NOT NULL,
  entity_json TEXT NOT NULL,
  etag TEXT NOT NULL,
  PRIMARY KEY (partition_key, row_key)
);

CREATE TABLE IF NOT EXISTS hooks (
  partition_key TEXT NOT NULL,
  row_key TEXT NOT NULL,
  entity_json TEXT NOT NULL,
  PRIMARY KEY (partition_key, row_key)
);

CREATE TABLE IF NOT EXISTS hookevents (
  partition_key TEXT NOT NULL,
  row_key TEXT NOT NULL,
  entity_json TEXT NOT NULL,
  PRIMARY KEY (partition_key, row_key)
);

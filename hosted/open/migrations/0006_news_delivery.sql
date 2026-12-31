CREATE TABLE news_with_delivery (
  name TEXT PRIMARY KEY,
  what TEXT NOT NULL,
  number INTEGER NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  delivery TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16))))
);
-- Existing rows may already be at the relay, even when their reply was lost.
INSERT INTO news_with_delivery (name, what, number, sent, delivery)
  SELECT name, what, number, sent, name FROM news;
DROP TABLE news;
ALTER TABLE news_with_delivery RENAME TO news;

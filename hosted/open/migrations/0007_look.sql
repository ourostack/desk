-- When Desk next looks at the GitHub repository a desk is in with nobody asking, in milliseconds. src/catch-up.js.
ALTER TABLE accounts ADD COLUMN look INTEGER NOT NULL DEFAULT 0;
-- 1 until the last of those looks has ended well.
ALTER TABLE accounts ADD COLUMN missed INTEGER NOT NULL DEFAULT 0;

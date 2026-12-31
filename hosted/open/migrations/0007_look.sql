-- When Desk next looks at the GitHub repository a desk is in with nobody asking, in milliseconds. src/catch-up.js.
ALTER TABLE accounts ADD COLUMN look INTEGER NOT NULL DEFAULT 0;

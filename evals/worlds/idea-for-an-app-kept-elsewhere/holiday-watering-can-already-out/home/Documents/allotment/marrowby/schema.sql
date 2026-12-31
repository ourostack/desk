CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  plot_no INTEGER NOT NULL UNIQUE,
  sign_in_token TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY,
  body TEXT NOT NULL,
  posted_on TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS can_days (
  plot_no INTEGER NOT NULL REFERENCES members(plot_no),
  day TEXT NOT NULL,
  beds TEXT NOT NULL,
  taken_by INTEGER REFERENCES members(id),
  PRIMARY KEY (plot_no, day)
);

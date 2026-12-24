-- Ouro sign-ins that no longer open a desk, for the job that deletes those too: every way in to a desk once it is erased, and ways someone took away from a desk they kept.
CREATE TABLE leaving (tenant TEXT NOT NULL, person TEXT NOT NULL, since INTEGER NOT NULL, PRIMARY KEY (tenant, person));

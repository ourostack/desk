-- The Ouro sign-ins of people who deleted their desk, for the job that deletes those too. A row is added once the desk is erased.
CREATE TABLE leaving (tenant TEXT NOT NULL, person TEXT NOT NULL, erased INTEGER NOT NULL, PRIMARY KEY (tenant, person));

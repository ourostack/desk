create table people (
  id integer primary key,
  name text not null,
  house text not null,
  push_token text
);

create table tools (
  id integer primary key,
  owner_id integer not null references people(id),
  name text not null,
  box integer not null,
  days integer not null default 7,
  owner_note text not null default ''
);

create table loans (
  id integer primary key,
  tool_id integer not null references tools(id),
  borrower_id integer not null references people(id),
  status text not null check (status in ('asked', 'agreed', 'out', 'back', 'no')),
  asked_at text not null,
  out_at text,
  due_on text,
  back_at text,
  doorbell integer not null default 1
);

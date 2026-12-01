CREATE TABLE member_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adult_id INTEGER NOT NULL REFERENCES adults(id),
  kind TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  task_id INTEGER REFERENCES tasks(id),
  created_at INTEGER NOT NULL
);

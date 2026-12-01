CREATE TABLE activity_ideas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  created_by_adult_id INTEGER REFERENCES adults(id),
  created_at INTEGER NOT NULL
);

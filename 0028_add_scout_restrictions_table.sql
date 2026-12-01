CREATE TABLE scout_restrictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scout_id INTEGER NOT NULL REFERENCES scouts(id),
  name TEXT NOT NULL,
  relationship TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by_adult_id INTEGER REFERENCES adults(id),
  created_at INTEGER NOT NULL
);

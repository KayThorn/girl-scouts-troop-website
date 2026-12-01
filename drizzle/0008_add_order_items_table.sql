CREATE TABLE order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_name TEXT NOT NULL,
  quantity TEXT NOT NULL DEFAULT '1',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'requested',
  requested_by_adult_id INTEGER REFERENCES adults(id),
  task_id INTEGER REFERENCES tasks(id),
  created_at INTEGER NOT NULL
);

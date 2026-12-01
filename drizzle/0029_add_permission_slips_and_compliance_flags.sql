ALTER TABLE adults ADD COLUMN background_check TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE adults ADD COLUMN driving_record TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE TABLE permission_slips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  calendar_item_id INTEGER REFERENCES calendar_items(id),
  title TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  scout_id INTEGER NOT NULL REFERENCES scouts(id),
  status TEXT NOT NULL DEFAULT 'assigned',
  completed_by_adult_id INTEGER REFERENCES adults(id),
  completed_at INTEGER,
  created_by_adult_id INTEGER REFERENCES adults(id),
  created_at INTEGER NOT NULL
);

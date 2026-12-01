ALTER TABLE adults ADD COLUMN codeword_salt TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE adults ADD COLUMN codeword_hash TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE adults ADD COLUMN pin_text TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE adults ADD COLUMN codeword_text TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE TABLE trusted_networks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adult_id INTEGER NOT NULL REFERENCES adults(id),
  network_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE login_challenges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adult_id INTEGER NOT NULL REFERENCES adults(id),
  network_key TEXT NOT NULL DEFAULT '',
  code_salt TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts_left INTEGER NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'pending',
  source TEXT NOT NULL DEFAULT 'login',
  expires_at_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE credential_access_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_adult_id INTEGER NOT NULL REFERENCES adults(id),
  target_adult_id INTEGER NOT NULL REFERENCES adults(id),
  created_at INTEGER NOT NULL
);

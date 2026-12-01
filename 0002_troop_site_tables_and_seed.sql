DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE adults (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  birthday TEXT NOT NULL DEFAULT '',
  is_admin INTEGER NOT NULL DEFAULT 0,
  pin_salt TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  must_change_pin INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE scouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  level TEXT NOT NULL,
  shirt_size TEXT NOT NULL DEFAULT '',
  birthday TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE adult_scouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adult_id INTEGER NOT NULL REFERENCES adults(id),
  scout_id INTEGER NOT NULL REFERENCES scouts(id)
);
--> statement-breakpoint
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  assignee_type TEXT NOT NULL DEFAULT 'troop',
  adult_id INTEGER REFERENCES adults(id),
  scout_id INTEGER REFERENCES scouts(id),
  created_by_adult_id INTEGER REFERENCES adults(id),
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
--> statement-breakpoint
CREATE TABLE fees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  due_date TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unpaid',
  payment_method TEXT NOT NULL DEFAULT '',
  scout_id INTEGER REFERENCES scouts(id),
  adult_id INTEGER REFERENCES adults(id),
  paid_at INTEGER,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE sessions (
  token TEXT PRIMARY KEY,
  adult_id INTEGER NOT NULL REFERENCES adults(id),
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
INSERT INTO adults (name, role, birthday, is_admin, pin_salt, pin_hash, must_change_pin, created_at) VALUES
  ('Michelle Grey', 'Troop Leader', '', 0, 'salt-michelle', '3b4886b167983bf717c8556ff535155cc05f786b93de2711a89b2485e73a8a87', 1, 1796076008000),
  ('Kayla Thornhill', 'Co-Leader, Treasurer, Schedule Coordinator', '05-01', 1, 'salt-kayla', 'b3977bcb994bb92f2b2e221a97f1fe5a4e3804c6f069bcaa34bdfebc68d0c015', 1, 1796076008000),
  ('Amy Hobbs', 'Badge Coordinator, Activity Coordinator', '', 0, 'salt-amy', 'ac96a1f533875b1c7c092a1e6b8a4168a35dbab0328a9faf95bdcc6be7948ae4', 1, 1796076008000),
  ('Kristy Bevis', '', '', 0, 'salt-kristy', '8b2b250a95282634f652a797c3ffab3b7b140fd95e77e2301c2809f4f83da680', 1, 1796076008000),
  ('Erin Wittscheck', '', '', 0, 'salt-erin', '8ca5322882c44723fde461ee4447793d2c9bd3c0a04c4a6dc84da00e8c78566d', 1, 1796076008000);
--> statement-breakpoint
INSERT INTO scouts (name, level, shirt_size, birthday, created_at) VALUES
  ('Tatum T.', 'Daisy', 'Medium', '12-07', 1796076008000),
  ('Addy T.', 'Daisy', 'Small', '06-28', 1796076008000),
  ('Peri H.', 'Brownie', 'Medium', '', 1796076008000),
  ('Louise T.', 'Daisy', 'Medium', '10-12', 1796076008000),
  ('Millie W.', 'Brownie', 'Large', '04-24', 1796076008000),
  ('Abby G.', 'Junior', 'Large', '', 1796076008000);
--> statement-breakpoint
INSERT INTO adult_scouts (adult_id, scout_id)
  SELECT a.id, s.id FROM adults a, scouts s
  WHERE (a.name = 'Kayla Thornhill' AND s.name IN ('Tatum T.', 'Addy T.'))
     OR (a.name = 'Amy Hobbs' AND s.name = 'Peri H.')
     OR (a.name = 'Kristy Bevis' AND s.name = 'Louise T.')
     OR (a.name = 'Erin Wittscheck' AND s.name = 'Millie W.')
     OR (a.name = 'Michelle Grey' AND s.name = 'Abby G.');
--> statement-breakpoint
INSERT INTO tasks (title, notes, due_date, status, assignee_type, adult_id, scout_id, created_by_adult_id, created_at, completed_at)
  SELECT 'Get set up on the Digital Cookie app', 'Cookie season goes live December 7, 2026 — finish setup before then.', '2026-12-06', 'open', 'scout', NULL, s.id, NULL, 1796076008000, NULL
  FROM scouts s;
--> statement-breakpoint
INSERT INTO tasks (title, notes, due_date, status, assignee_type, adult_id, scout_id, created_by_adult_id, created_at, completed_at)
  SELECT 'Set a cookie goal (boxes)', 'Sit down together and pick a personal box goal for the season.', '2026-12-06', 'open', 'scout', NULL, s.id, NULL, 1796076008000, NULL
  FROM scouts s;
--> statement-breakpoint
INSERT INTO tasks (title, notes, due_date, status, assignee_type, adult_id, scout_id, created_by_adult_id, created_at, completed_at)
  SELECT 'Confirm every scout is set up on Digital Cookie before the Dec 7 go-live', 'Check in with each family: app downloaded and cookie goal set.', '2026-12-06', 'open', 'adult', a.id, NULL, NULL, 1796076008000, NULL
  FROM adults a WHERE a.name = 'Michelle Grey';
--> statement-breakpoint
INSERT INTO tasks (title, notes, due_date, status, assignee_type, adult_id, scout_id, created_by_adult_id, created_at, completed_at)
  SELECT 'Track cookie-season prep for all six scouts', 'Follow up on Digital Cookie app setup and goal-setting ahead of the December 7, 2026 go-live.', '2026-12-06', 'open', 'adult', a.id, NULL, NULL, 1796076008000, NULL
  FROM adults a WHERE a.name = 'Kayla Thornhill';
--> statement-breakpoint
INSERT INTO tasks (title, notes, due_date, status, assignee_type, adult_id, scout_id, created_by_adult_id, created_at, completed_at) VALUES
  ('Cookie season prep: every scout on Digital Cookie with a goal set', 'Troop-wide prep before cookie season goes live December 7, 2026.', '2026-12-06', 'open', 'troop', NULL, NULL, NULL, 1796076008000, NULL);
--> statement-breakpoint
INSERT INTO settings (key, value) VALUES
  ('council', 'Girl Scouts of North-Central Alabama'),
  ('troop_number', ''),
  ('meeting', 'First Wednesday of every month at 5:00 PM'),
  ('meeting_location', '');

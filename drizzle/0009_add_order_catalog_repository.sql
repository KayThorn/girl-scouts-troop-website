CREATE TABLE order_catalog (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  price_cents INTEGER,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO order_catalog (name, category, notes, price_cents, created_at) VALUES
  ('Vest', 'Uniform', 'Required for every scout', NULL, 1796076008000),
  ('Flag patch', 'Uniform', 'Required for every scout', NULL, 1796076008000),
  ('Council identification', 'Uniform', 'Required for every scout', NULL, 1796076008000),
  ('Troop numeral', 'Uniform', 'Required for every scout — Troop 20045', NULL, 1796076008000),
  ('Insignia tab', 'Uniform', 'Required for every scout', NULL, 1796076008000),
  ('World Trefoil pin', 'Uniform', 'Required for every scout', NULL, 1796076008000),
  ('Membership pin', 'Uniform', 'Required for every scout', NULL, 1796076008000),
  ('Troop crest', 'Uniform', 'Required for Brownies and above', NULL, 1796076008000),
  ('Sash', 'Uniform', 'Optional', NULL, 1796076008000),
  ('Beret', 'Uniform', 'Optional', NULL, 1796076008000),
  ('Handbook (hard copy)', 'Uniform', 'Optional — hard copy of the handbook', NULL, 1796076008000);

ALTER TABLE order_catalog ADD COLUMN level_specific INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE order_items ADD COLUMN level TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE order_catalog SET level_specific = 1 WHERE name IN ('Vest', 'Council identification', 'Troop numeral', 'Insignia tab', 'Membership pin', 'Troop crest');

ALTER TABLE order_items ADD COLUMN size TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE order_catalog ADD COLUMN is_clothing INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE order_catalog ADD COLUMN sizes TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE order_catalog SET is_clothing = 1, sizes = 'XS,Small,Medium,Large,XL,2XL' WHERE name IN ('Vest', 'Sash');

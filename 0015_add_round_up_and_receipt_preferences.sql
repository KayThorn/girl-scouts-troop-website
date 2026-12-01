ALTER TABLE adults ADD COLUMN round_up_mode TEXT NOT NULL DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE adults ADD COLUMN round_up_amount_cents INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE adults ADD COLUMN receipt_preference TEXT NOT NULL DEFAULT '';

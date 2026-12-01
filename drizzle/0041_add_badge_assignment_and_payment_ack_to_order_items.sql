ALTER TABLE `order_items` ADD COLUMN `for_scout_id` integer REFERENCES `scouts`(`id`);
--> statement-breakpoint
ALTER TABLE `order_items` ADD COLUMN `payment_required` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `order_items` ADD COLUMN `pay_ack_at` integer;
--> statement-breakpoint
ALTER TABLE `order_items` ADD COLUMN `pay_ack_by` integer REFERENCES `adults`(`id`);

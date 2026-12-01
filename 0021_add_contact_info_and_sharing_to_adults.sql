ALTER TABLE `adults` ADD COLUMN `email` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `adults` ADD COLUMN `phone` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `adults` ADD COLUMN `contact_sharing` text DEFAULT 'admin' NOT NULL;

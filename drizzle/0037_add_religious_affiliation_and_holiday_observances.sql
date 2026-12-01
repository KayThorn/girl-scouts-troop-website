ALTER TABLE `adults` ADD COLUMN `religious_affiliation` text DEFAULT '' NOT NULL;
--> statement-breakpoint
CREATE TABLE `holiday_observances` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`adult_id` integer NOT NULL REFERENCES `adults`(`id`),
	`holiday_key` text NOT NULL,
	`observes` integer NOT NULL
);

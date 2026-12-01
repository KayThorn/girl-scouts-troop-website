CREATE TABLE `account_funds` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`subject_adult_id` integer REFERENCES `adults`(`id`),
	`subject_scout_id` integer REFERENCES `scouts`(`id`),
	`amount_cents` integer NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`given_by_adult_id` integer NOT NULL REFERENCES `adults`(`id`),
	`created_at` integer NOT NULL
);

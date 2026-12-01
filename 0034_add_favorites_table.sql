CREATE TABLE `favorites` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`subject_adult_id` integer REFERENCES `adults`(`id`),
	`subject_scout_id` integer REFERENCES `scouts`(`id`),
	`item_name` text NOT NULL,
	`created_by_adult_id` integer REFERENCES `adults`(`id`),
	`created_at` integer NOT NULL
);

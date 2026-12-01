CREATE TABLE `birthday_prompt_dismissals` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`viewer_adult_id` integer NOT NULL REFERENCES `adults`(`id`),
	`subject_adult_id` integer REFERENCES `adults`(`id`),
	`subject_scout_id` integer REFERENCES `scouts`(`id`),
	`occurrence_date` text NOT NULL,
	`created_at` integer NOT NULL
);

CREATE TABLE `round_up_allocations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`adult_id` integer NOT NULL REFERENCES `adults`(`id`),
	`scout_id` integer REFERENCES `scouts`(`id`),
	`percent` integer NOT NULL DEFAULT 100
);

ALTER TABLE `calendar_items` ADD COLUMN `mandatory` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE `event_optins` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `calendar_item_id` integer NOT NULL REFERENCES `calendar_items`(`id`),
  `adult_id` integer REFERENCES `adults`(`id`),
  `scout_id` integer REFERENCES `scouts`(`id`),
  `recorded_by_adult_id` integer NOT NULL REFERENCES `adults`(`id`),
  `created_at` integer NOT NULL
);

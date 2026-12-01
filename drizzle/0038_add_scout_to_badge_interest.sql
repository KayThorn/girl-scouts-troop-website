ALTER TABLE `badge_interest` ADD COLUMN `scout_id` integer REFERENCES `scouts`(`id`);

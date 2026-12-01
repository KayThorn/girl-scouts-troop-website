CREATE TABLE IF NOT EXISTS `event_categories` (
  `id` integer PRIMARY KEY AUTOINCREMENT,
  `name` text DEFAULT '' NOT NULL,
  `color` text DEFAULT '#7a8b99' NOT NULL,
  `sort_order` integer DEFAULT 0 NOT NULL,
  `created_at` integer NOT NULL
);
ALTER TABLE `calendar_items` ADD COLUMN `location` text DEFAULT '' NOT NULL;
ALTER TABLE `calendar_items` ADD COLUMN `category_id` integer REFERENCES `event_categories`(`id`);
INSERT INTO `event_categories` (`name`, `color`, `sort_order`, `created_at`) VALUES
  ('Meeting', '#5b7a68', 1, 1796188800000),
  ('Event', '#7a8b99', 2, 1796188800000),
  ('Cookie Season', '#a67c52', 3, 1796188800000),
  ('Fundraiser', '#8a6d9e', 4, 1796188800000),
  ('Field Trip', '#4e7a8a', 5, 1796188800000),
  ('Ceremony', '#9e7b8a', 6, 1796188800000);

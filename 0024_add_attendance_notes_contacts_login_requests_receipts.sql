ALTER TABLE `tasks` ADD COLUMN `calendar_item_id` integer REFERENCES calendar_items(id);
--> statement-breakpoint
ALTER TABLE `adults` ADD COLUMN `round_up_scout_id` integer REFERENCES scouts(id);
--> statement-breakpoint
ALTER TABLE `order_items` ADD COLUMN `received_confirmed_at` integer;
--> statement-breakpoint
ALTER TABLE `order_items` ADD COLUMN `received_confirmed_by` integer REFERENCES adults(id);
--> statement-breakpoint
CREATE TABLE `attendance` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `calendar_item_id` integer NOT NULL REFERENCES calendar_items(id),
  `scout_id` integer REFERENCES scouts(id),
  `adult_id` integer REFERENCES adults(id),
  `present` integer DEFAULT 1 NOT NULL,
  `recorded_by_adult_id` integer NOT NULL REFERENCES adults(id),
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `event_notes` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `calendar_item_id` integer NOT NULL REFERENCES calendar_items(id),
  `note_type` text DEFAULT 'event' NOT NULL,
  `body` text DEFAULT '' NOT NULL,
  `created_by_adult_id` integer REFERENCES adults(id),
  `updated_by_adult_id` integer REFERENCES adults(id),
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `emergency_contacts` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `scout_id` integer NOT NULL REFERENCES scouts(id),
  `name` text NOT NULL,
  `relationship` text DEFAULT '' NOT NULL,
  `phone` text DEFAULT '' NOT NULL,
  `notes` text DEFAULT '' NOT NULL,
  `created_by_adult_id` integer REFERENCES adults(id),
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `pickup_people` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `scout_id` integer NOT NULL REFERENCES scouts(id),
  `name` text NOT NULL,
  `relationship` text DEFAULT '' NOT NULL,
  `phone` text DEFAULT '' NOT NULL,
  `photo_blob_key` text DEFAULT '' NOT NULL,
  `notes` text DEFAULT '' NOT NULL,
  `created_by_adult_id` integer REFERENCES adults(id),
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `login_requests` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `requested_by_adult_id` integer NOT NULL REFERENCES adults(id),
  `scout_id` integer NOT NULL REFERENCES scouts(id),
  `name` text NOT NULL,
  `relationship` text DEFAULT '' NOT NULL,
  `email` text DEFAULT '' NOT NULL,
  `phone` text DEFAULT '' NOT NULL,
  `notes` text DEFAULT '' NOT NULL,
  `status` text DEFAULT 'pending' NOT NULL,
  `created_adult_id` integer REFERENCES adults(id),
  `task_id` integer REFERENCES tasks(id),
  `created_at` integer NOT NULL,
  `resolved_at` integer
);
--> statement-breakpoint
CREATE TABLE `receipts` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `adult_id` integer NOT NULL REFERENCES adults(id),
  `title` text DEFAULT '' NOT NULL,
  `note` text DEFAULT '' NOT NULL,
  `tax_rate_percent` text DEFAULT '0' NOT NULL,
  `lines_json` text DEFAULT '[]' NOT NULL,
  `subtotal_cents` integer DEFAULT 0 NOT NULL,
  `tax_cents` integer DEFAULT 0 NOT NULL,
  `shipping_cents` integer DEFAULT 0 NOT NULL,
  `round_up_cents` integer DEFAULT 0 NOT NULL,
  `round_up_designation` text DEFAULT '' NOT NULL,
  `total_cents` integer DEFAULT 0 NOT NULL,
  `unpriced_count` integer DEFAULT 0 NOT NULL,
  `created_by_adult_id` integer REFERENCES adults(id),
  `created_at` integer NOT NULL
);

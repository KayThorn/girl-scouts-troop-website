CREATE TABLE `positions` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `name` text NOT NULL,
  `description` text DEFAULT '' NOT NULL,
  `capacity` integer DEFAULT 1 NOT NULL,
  `sort_order` integer DEFAULT 0 NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `role_signups` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `adult_id` integer NOT NULL REFERENCES `adults`(`id`),
  `position_id` integer NOT NULL REFERENCES `positions`(`id`),
  `status` text DEFAULT 'pending' NOT NULL,
  `task_id` integer REFERENCES `tasks`(`id`),
  `created_at` integer NOT NULL,
  `resolved_at` integer
);
--> statement-breakpoint
INSERT INTO `positions` (`name`, `description`, `capacity`, `sort_order`, `created_at`) VALUES
  ('Troop Leader', 'Leads the troop: plans the year with the co-leader, runs the meetings, and is the troop''s main contact with the council.', 1, 1, 1796076008000),
  ('Co-Leader', 'Helps the troop leader plan and run meetings, activities, and trips, and steps in when the leader can''t be there.', 1, 2, 1796076008000),
  ('Treasurer', 'Tracks the troop''s money — dues, fees, and spending — keeps the receipts, and reports the balance to the troop.', 1, 3, 1796076008000),
  ('Secretary', 'Keeps troop records and meeting notes, tracks attendance and permission forms, and helps with messages to families.', 1, 4, 1796076008000),
  ('Schedule Coordinator', 'Keeps the troop calendar up to date — meetings, events, and deadlines — and sends reminders to families.', 1, 5, 1796076008000),
  ('Troop Cookie Manager', 'Runs cookie season for the troop: cookie orders, booth scheduling, money tracking, and Digital Cookie setup.', 1, 6, 1796076008000),
  ('Fall Product Manager', 'Runs the fall product sale for the troop: orders, deliveries, and money tracking.', 1, 7, 1796076008000),
  ('First Aider', 'Holds current first aid/CPR certification, brings the first aid kit to meetings and outings, and helps with minor injuries.', 2, 8, 1796076008000),
  ('Snack Coordinator', 'Coordinates the snack rotation for meetings and reminds families when it''s their turn.', 1, 9, 1796076008000),
  ('Troop Photographer', 'Takes photos at meetings, events, and trips for the troop''s records and for updates to families.', 2, 10, 1796076008000),
  ('Field Trip Coordinator', 'Plans troop outings: books venues, arranges permission forms, and coordinates drivers.', 1, 11, 1796076008000),
  ('Chaperone & Driver', 'Helps supervise and drive on field trips and outings. Several volunteers can share this one.', 10, 12, 1796076008000);

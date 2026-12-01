ALTER TABLE `adults` ADD COLUMN `allergies` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `adults` ADD COLUMN `dietary_restrictions` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `adults` ADD COLUMN `accommodations` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `adults` ADD COLUMN `work_schedule` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `adults` ADD COLUMN `extracurricular_schedule` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `scouts` ADD COLUMN `allergies` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `scouts` ADD COLUMN `dietary_restrictions` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `scouts` ADD COLUMN `accommodations` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `scouts` ADD COLUMN `extracurricular_schedule` text DEFAULT '' NOT NULL;

INSERT OR IGNORE INTO settings (key, value) SELECT 'migration_step_worker_created', value FROM settings WHERE key = 'migration_step_pages_created';
--> statement-breakpoint
DELETE FROM settings WHERE key = 'migration_step_pages_created';

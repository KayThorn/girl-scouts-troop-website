INSERT INTO settings (key, value) VALUES ('migration_step_data_imported', '1')
ON CONFLICT(key) DO UPDATE SET value = '1';

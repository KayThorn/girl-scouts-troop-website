INSERT INTO settings (key, value) VALUES ('troop_number', '20045') ON CONFLICT(key) DO UPDATE SET value = '20045';
--> statement-breakpoint
INSERT INTO settings (key, value) VALUES ('troop_email', 'ncal.troop20045@gmail.com') ON CONFLICT(key) DO UPDATE SET value = 'ncal.troop20045@gmail.com';

ALTER TABLE `adults` ADD COLUMN `is_test_account` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
INSERT INTO `adults` (`name`, `role`, `birthday`, `is_admin`, `pin_salt`, `pin_hash`, `must_change_pin`, `created_at`, `show_birthday`, `receipt_preference`, `email`, `phone`, `address`, `contact_sharing`, `profile_na`, `setup_answered`, `codeword_salt`, `codeword_hash`, `pin_text`, `codeword_text`, `is_test_account`)
SELECT 'Test Account', 'Site testing (hidden)', '', 1, 'testpin-7f3a', 'c4b5a3775f2a8e0270790e420ec994fad95c83259bdaed49d750ccefb318788b', 0, 1796090400000, 0, 'none', 'test@example.com', '555-010-0000', 'Test address on file', 'admin', 'allergies,dietaryRestrictions,accommodations,workSchedule,extracurricularSchedule', 'contact,photo', 'testcode-9b1c', 'aa53b236d3c72892e2b6b9d879780f081e3946d2dcdd0b1b41289d61fb2ed3d0', '864209', 'testtulip42', 1
WHERE NOT EXISTS (SELECT 1 FROM `adults` WHERE `name` = 'Test Account');

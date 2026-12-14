CREATE TABLE benefit_paid_new (id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id INTEGER NOT NULL, day INTEGER NOT NULL, blocks INTEGER NOT NULL DEFAULT 0, paid_at INTEGER NOT NULL DEFAULT 0);
--> statement-breakpoint
INSERT INTO benefit_paid_new (citizen_id, day, blocks, paid_at) SELECT citizen_id, day, blocks, paid_at FROM benefit_paid;
--> statement-breakpoint
DROP TABLE benefit_paid;
--> statement-breakpoint
ALTER TABLE benefit_paid_new RENAME TO benefit_paid;

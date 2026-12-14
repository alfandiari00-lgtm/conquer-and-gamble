ALTER TABLE citizens ADD COLUMN arrival_reveal_at INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE admin_assignments ADD COLUMN taken_at INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE bounty_collections_new (placer_id INTEGER NOT NULL, collector_id INTEGER NOT NULL, target_id INTEGER NOT NULL DEFAULT 0, day INTEGER NOT NULL, amount_milli INTEGER NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (placer_id, collector_id, target_id, day));
--> statement-breakpoint
INSERT INTO bounty_collections_new (placer_id, collector_id, target_id, day, amount_milli, count) SELECT placer_id, collector_id, 0, day, amount_milli, count FROM bounty_collections;
--> statement-breakpoint
DROP TABLE bounty_collections;
--> statement-breakpoint
ALTER TABLE bounty_collections_new RENAME TO bounty_collections
--> statement-breakpoint
ALTER TABLE education_enrollments ADD COLUMN paid_gold INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE education_enrollments ADD COLUMN paid_energy INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE countries ADD COLUMN name_norm TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE parties ADD COLUMN name_norm TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE companies ADD COLUMN name_norm TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE countries SET name_norm = lower(trim(name));
--> statement-breakpoint
UPDATE parties SET name_norm = lower(trim(name));
--> statement-breakpoint
UPDATE companies SET name_norm = lower(trim(name));
--> statement-breakpoint
CREATE TABLE share_lots (id INTEGER PRIMARY KEY AUTOINCREMENT, citizen_id INTEGER NOT NULL, company_id INTEGER NOT NULL, qty INTEGER NOT NULL DEFAULT 0, acquired_day INTEGER NOT NULL DEFAULT 0);
--> statement-breakpoint
INSERT INTO share_lots (citizen_id, company_id, qty, acquired_day) SELECT citizen_id, company_id, qty, acquired_day FROM share_holdings WHERE qty > 0;
--> statement-breakpoint
CREATE TABLE election_candidates (cycle INTEGER NOT NULL, ballot TEXT NOT NULL, country_id INTEGER NOT NULL, choice_id INTEGER NOT NULL, PRIMARY KEY (cycle, ballot, country_id, choice_id));
--> statement-breakpoint
CREATE TABLE staff_ledger (citizen_id INTEGER NOT NULL, company_id INTEGER NOT NULL, day INTEGER NOT NULL, wage_paid INTEGER NOT NULL DEFAULT 0, left_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (citizen_id, company_id, day));
--> statement-breakpoint
CREATE TABLE respect_daily (party_id INTEGER NOT NULL, citizen_id INTEGER NOT NULL, day INTEGER NOT NULL, amount INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (party_id, citizen_id, day));
--> statement-breakpoint
UPDATE benefit_paid SET blocks = blocks * 20;

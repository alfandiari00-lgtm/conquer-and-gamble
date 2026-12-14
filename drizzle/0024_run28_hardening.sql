ALTER TABLE companies ADD COLUMN dividend_carry INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE companies SET dividend_carry = CAST(pool_carry AS INTEGER), pool_carry = pool_carry - CAST(pool_carry AS INTEGER) WHERE pool_carry >= 1;
--> statement-breakpoint
ALTER TABLE citizens ADD COLUMN attack_xp_day INTEGER NOT NULL DEFAULT -1;
--> statement-breakpoint
ALTER TABLE citizens ADD COLUMN attack_xp_today INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE citizens ADD COLUMN last_mine_at INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE rent_claims ADD COLUMN property_id INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE UNIQUE INDEX rent_claims_property_day28 ON rent_claims(property_id, day) WHERE property_id > 0;
--> statement-breakpoint
ALTER TABLE rebellion_supports ADD COLUMN uid TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE rebellion_supports SET uid = region_id || ':' || citizen_id || ':' || created_at WHERE uid = '';
--> statement-breakpoint
UPDATE casino_hands SET created_at = CAST(strftime('%s','now') AS INTEGER) * 1000 WHERE created_at = 0;

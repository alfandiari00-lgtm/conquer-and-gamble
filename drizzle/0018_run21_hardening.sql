CREATE TABLE benefit_paid (
  citizen_id INTEGER NOT NULL,
  day INTEGER NOT NULL,
  blocks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (citizen_id, day)
);
--> statement-breakpoint
DELETE FROM benefit_holds WHERE id NOT IN (SELECT MIN(id) FROM benefit_holds GROUP BY citizen_id, company_id);
--> statement-breakpoint
CREATE UNIQUE INDEX benefit_holds_citizen_company ON benefit_holds (citizen_id, company_id);
--> statement-breakpoint
CREATE UNIQUE INDEX property_auctions_one_active ON property_auctions (property_id) WHERE status = 'active';
--> statement-breakpoint
DELETE FROM properties WHERE id NOT IN (SELECT MIN(id) FROM properties GROUP BY citizen_id, tier_key);
--> statement-breakpoint
CREATE UNIQUE INDEX properties_citizen_tier ON properties (citizen_id, tier_key);
--> statement-breakpoint
ALTER TABLE share_holdings ADD COLUMN acquired_day INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE citizens ADD COLUMN holiday_day INTEGER NOT NULL DEFAULT -1;
--> statement-breakpoint
ALTER TABLE citizens ADD COLUMN citizenship_at INTEGER NOT NULL DEFAULT 0;

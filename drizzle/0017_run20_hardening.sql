ALTER TABLE citizens ADD COLUMN admin_last_shift_at integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE citizens ADD COLUMN city_job_day integer NOT NULL DEFAULT -1;
--> statement-breakpoint
ALTER TABLE citizens ADD COLUMN last_arrival_at integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE citizens ADD COLUMN regen_json text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE countries ADD COLUMN policy text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE countries ADD COLUMN policy_until integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE countries ADD COLUMN mobilisation_until integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE countries ADD COLUMN holiday_until integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE countries ADD COLUMN last_war_at integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE companies ADD COLUMN prod_carry real NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE companies ADD COLUMN pool_carry real NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE benefit_holds ADD COLUMN blocks_at_start integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE bounties ADD COLUMN expires_at integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE rebellion_supports (
  region_id text NOT NULL,
  citizen_id integer NOT NULL,
  created_at integer NOT NULL DEFAULT 0,
  PRIMARY KEY (region_id, citizen_id)
);
--> statement-breakpoint
CREATE TABLE war_side_locks (
  war_id integer NOT NULL,
  citizen_id integer NOT NULL,
  side text NOT NULL,
  PRIMARY KEY (war_id, citizen_id)
);
--> statement-breakpoint
UPDATE inventory SET qty = (SELECT SUM(qty) FROM inventory i2 WHERE i2.citizen_id = inventory.citizen_id AND i2.item = inventory.item) WHERE id IN (SELECT MIN(id) FROM inventory GROUP BY citizen_id, item);
--> statement-breakpoint
DELETE FROM inventory WHERE id NOT IN (SELECT MIN(id) FROM inventory GROUP BY citizen_id, item);
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_citizen_item_unique ON inventory (citizen_id, item);
--> statement-breakpoint
DELETE FROM employees WHERE id NOT IN (SELECT MIN(id) FROM employees GROUP BY company_id, citizen_id);
--> statement-breakpoint
CREATE UNIQUE INDEX employees_company_citizen_unique ON employees (company_id, citizen_id);
--> statement-breakpoint
UPDATE share_holdings SET qty = (SELECT SUM(qty) FROM share_holdings h2 WHERE h2.citizen_id = share_holdings.citizen_id AND h2.company_id = share_holdings.company_id) WHERE id IN (SELECT MIN(id) FROM share_holdings GROUP BY citizen_id, company_id);
--> statement-breakpoint
DELETE FROM share_holdings WHERE id NOT IN (SELECT MIN(id) FROM share_holdings GROUP BY citizen_id, company_id);
--> statement-breakpoint
CREATE UNIQUE INDEX share_holdings_citizen_company_unique ON share_holdings (citizen_id, company_id);
--> statement-breakpoint
DELETE FROM benefit_holds WHERE id NOT IN (SELECT MIN(id) FROM benefit_holds GROUP BY citizen_id, company_id);


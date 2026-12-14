ALTER TABLE citizens ADD COLUMN admin_tenure_start_at INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE citizens ADD COLUMN admin_last_resign_at INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE payout_ledger (
  ledger_key TEXT PRIMARY KEY,
  citizen_id INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL,
  paid_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE fault_points (
  point TEXT PRIMARY KEY,
  armed INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE UNIQUE INDEX countries_name_norm27_unique ON countries(name_norm) WHERE name_norm != '';
--> statement-breakpoint
CREATE UNIQUE INDEX parties_name_norm27_unique ON parties(name_norm) WHERE name_norm != '';
--> statement-breakpoint
CREATE UNIQUE INDEX companies_name_norm27_unique ON companies(name_norm) WHERE name_norm != '';
--> statement-breakpoint
ALTER TABLE casino_hands ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;

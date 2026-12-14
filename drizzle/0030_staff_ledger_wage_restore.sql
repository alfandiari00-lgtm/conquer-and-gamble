ALTER TABLE staff_ledger ADD COLUMN last_wage INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE staff_ledger ADD COLUMN pending_wage INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE staff_ledger ADD COLUMN pending_wage_at INTEGER NOT NULL DEFAULT 0;

ALTER TABLE payout_ledger ADD COLUMN committed integer NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE payout_ledger SET committed = 1 WHERE paid_at = 0;
--> statement-breakpoint
ALTER TABLE employees ADD COLUMN hired_at integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE employees ADD COLUMN wage_changed_at integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE employees ADD COLUMN prev_wage integer NOT NULL DEFAULT 0;

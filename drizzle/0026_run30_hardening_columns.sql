ALTER TABLE citizens ADD COLUMN jail_ext_used integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE citizens ADD COLUMN bust_xp_day text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE citizens ADD COLUMN bust_xp_today integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE employees ADD COLUMN pending_wage integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE employees ADD COLUMN pending_wage_at integer NOT NULL DEFAULT 0;

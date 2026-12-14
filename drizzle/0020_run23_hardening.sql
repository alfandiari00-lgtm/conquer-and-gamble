ALTER TABLE countries ADD COLUMN tax_carry_half integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE request_receipts ADD COLUMN args_hash text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE property_auctions ADD COLUMN original_ends_at integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE casino_pair_daily (
  citizen_id integer NOT NULL,
  opponent_id integer NOT NULL,
  day integer NOT NULL,
  net_credited integer NOT NULL DEFAULT 0,
  wins integer NOT NULL DEFAULT 0,
  PRIMARY KEY (citizen_id, opponent_id, day)
);

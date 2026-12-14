ALTER TABLE world ADD COLUMN weather_salt integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE market_listings ADD COLUMN seller_country_id integer;
--> statement-breakpoint
ALTER TABLE bursa_orders ADD COLUMN seller_country_id integer;
--> statement-breakpoint
ALTER TABLE knc_orders ADD COLUMN seller_country_id integer;
--> statement-breakpoint
ALTER TABLE benefit_holds ADD COLUMN due_gold integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE benefit_holds ADD COLUMN due_blocks integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE travel_journeys ADD COLUMN flag_delay_ms integer DEFAULT 60000 NOT NULL;
--> statement-breakpoint
CREATE TABLE rent_claims (
  citizen_id integer NOT NULL,
  tier_key text NOT NULL,
  day integer NOT NULL,
  PRIMARY KEY (citizen_id, tier_key, day)
);
--> statement-breakpoint
CREATE TABLE subscription_payments (
  newspaper_id integer NOT NULL,
  citizen_id integer NOT NULL,
  paid_at integer DEFAULT 0 NOT NULL,
  PRIMARY KEY (newspaper_id, citizen_id)
);
--> statement-breakpoint
CREATE TABLE bounty_collections (
  placer_id integer NOT NULL,
  collector_id integer NOT NULL,
  day integer NOT NULL,
  amount_milli integer DEFAULT 0 NOT NULL,
  count integer DEFAULT 0 NOT NULL,
  PRIMARY KEY (placer_id, collector_id, day)
);

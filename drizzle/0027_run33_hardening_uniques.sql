CREATE UNIQUE INDEX IF NOT EXISTS racing_cars_citizen_model_unique ON racing_cars (citizen_id, model_key);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS race_entries_race_citizen_unique ON race_entries (race_id, citizen_id);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS votes_cycle_ballot_citizen_unique ON votes (cycle, ballot, citizen_id);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS parliament_seats_cycle_country_party_unique ON parliament_seats (cycle, country_id, party_id);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS wars_one_active_per_region ON wars (region_id) WHERE status = 'active';

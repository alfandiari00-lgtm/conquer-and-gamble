CREATE TABLE `travel_journeys` (
	`citizen_id` integer PRIMARY KEY NOT NULL,
	`from_region` text NOT NULL,
	`to_region` text NOT NULL,
	`started_at` integer DEFAULT 0 NOT NULL,
	`ends_at` integer NOT NULL,
	`duration_minutes` integer NOT NULL,
	`distance_km` integer NOT NULL,
	`fare_type` text NOT NULL,
	`fare_amount` integer NOT NULL,
	`weather` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `region_visits` (
	`citizen_id` integer NOT NULL,
	`region_id` text NOT NULL,
	`first_at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`citizen_id`, `region_id`)
);

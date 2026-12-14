CREATE TABLE `achievements` (
	`citizen_id` integer NOT NULL,
	`achievement_id` text NOT NULL,
	`earned_at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`citizen_id`, `achievement_id`)
);
--> statement-breakpoint
CREATE TABLE `achievement_stats` (
	`citizen_id` integer PRIMARY KEY NOT NULL,
	`stats_json` text DEFAULT '{}' NOT NULL
);

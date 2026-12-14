CREATE TABLE `weather_days` (
	`day` integer PRIMARY KEY NOT NULL,
	`season_key` text NOT NULL,
	`badai_count` integer DEFAULT 0 NOT NULL,
	`hujan_count` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE `races` ADD `weather_key` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `races` ADD `weather_day` integer DEFAULT -1 NOT NULL;

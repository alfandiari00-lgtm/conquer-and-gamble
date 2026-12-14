CREATE TABLE `racing_profiles` (
	`citizen_id` integer PRIMARY KEY NOT NULL,
	`license` integer DEFAULT 0 NOT NULL,
	`skill_milli` integer DEFAULT 0 NOT NULL,
	`racing_points` integer DEFAULT 0 NOT NULL,
	`cooldown_until` integer DEFAULT 0 NOT NULL,
	`active_car_id` integer,
	`races_finished` integer DEFAULT 0 NOT NULL,
	`races_won` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `racing_cars` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`citizen_id` integer NOT NULL,
	`model_key` text NOT NULL,
	`engine_lv` integer DEFAULT 0 NOT NULL,
	`turbo_lv` integer DEFAULT 0 NOT NULL,
	`ban_lv` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `races` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`track_id` text NOT NULL,
	`laps` integer DEFAULT 3 NOT NULL,
	`entry_fee` integer DEFAULT 0 NOT NULL,
	`max_racers` integer DEFAULT 6 NOT NULL,
	`class_tier` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`creator_id` integer,
	`starts_at` integer NOT NULL,
	`resolved_at` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `race_entries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`race_id` integer NOT NULL,
	`citizen_id` integer NOT NULL,
	`car_id` integer NOT NULL,
	`finish_pos` integer,
	`points_earned` integer DEFAULT 0 NOT NULL,
	`gold_earned` integer DEFAULT 0 NOT NULL,
	`crashed` integer DEFAULT 0 NOT NULL,
	`skill_gain_milli` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);

CREATE TABLE `daily_missions` (
	`citizen_id` integer PRIMARY KEY NOT NULL,
	`day` integer DEFAULT 0 NOT NULL,
	`missions_json` text DEFAULT '[]' NOT NULL,
	`streak` integer DEFAULT 0 NOT NULL,
	`last_claim_day` integer DEFAULT 0 NOT NULL,
	`all_bonus_day` integer DEFAULT 0 NOT NULL,
	`streak_bonus_day` integer DEFAULT 0 NOT NULL
);

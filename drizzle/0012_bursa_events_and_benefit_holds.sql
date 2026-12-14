CREATE TABLE `bursa_events` (
	`day` integer PRIMARY KEY NOT NULL,
	`event_key` text NOT NULL,
	`created_at` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `benefit_holds` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`citizen_id` integer NOT NULL,
	`company_id` integer NOT NULL,
	`since_day` integer NOT NULL,
	`last_payout_day` integer DEFAULT -1 NOT NULL,
	`cycles` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `benefit_holds_citizen_company_unique` ON `benefit_holds` (`citizen_id`,`company_id`);

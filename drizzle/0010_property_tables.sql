CREATE TABLE `properties` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`citizen_id` integer NOT NULL,
	`tier_key` text NOT NULL,
	`purchase_price` integer NOT NULL,
	`last_rent_day` integer DEFAULT -1 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `property_auctions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`property_id` integer NOT NULL,
	`seller_id` integer NOT NULL,
	`start_price` integer NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`winner_id` integer,
	`final_price` integer,
	`ends_at` integer NOT NULL,
	`resolved_at` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `property_bids` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`auction_id` integer NOT NULL,
	`citizen_id` integer NOT NULL,
	`amount` integer NOT NULL,
	`created_at` integer NOT NULL
);

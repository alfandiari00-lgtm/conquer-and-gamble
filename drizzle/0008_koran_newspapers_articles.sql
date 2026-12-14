CREATE TABLE `newspapers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner_citizen_id` integer NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `newspapers_name_unique` ON `newspapers` (`name`);
--> statement-breakpoint
CREATE UNIQUE INDEX `newspapers_owner_unique` ON `newspapers` (`owner_citizen_id`);
--> statement-breakpoint
CREATE TABLE `articles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`newspaper_id` integer NOT NULL,
	`author_citizen_id` integer NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`category` text NOT NULL,
	`votes` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `article_votes` (
	`article_id` integer NOT NULL,
	`citizen_id` integer NOT NULL,
	PRIMARY KEY(`article_id`, `citizen_id`)
);
--> statement-breakpoint
CREATE TABLE `subscriptions` (
	`newspaper_id` integer NOT NULL,
	`citizen_id` integer NOT NULL,
	PRIMARY KEY(`newspaper_id`, `citizen_id`)
);

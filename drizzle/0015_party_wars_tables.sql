CREATE TABLE `party_wars` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`attacker_party_id` integer NOT NULL,
	`defender_party_id` integer NOT NULL,
	`declaring_leader_id` integer NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`attacker_score` integer DEFAULT 0 NOT NULL,
	`defender_score` integer DEFAULT 0 NOT NULL,
	`attacker_chain` integer DEFAULT 0 NOT NULL,
	`defender_chain` integer DEFAULT 0 NOT NULL,
	`attacker_best_chain` integer DEFAULT 0 NOT NULL,
	`defender_best_chain` integer DEFAULT 0 NOT NULL,
	`attacker_last_score_at` integer DEFAULT 0 NOT NULL,
	`defender_last_score_at` integer DEFAULT 0 NOT NULL,
	`fee_pot` integer DEFAULT 0 NOT NULL,
	`respect_attacker` integer DEFAULT 0 NOT NULL,
	`respect_defender` integer DEFAULT 0 NOT NULL,
	`pot_per_member` integer DEFAULT 0 NOT NULL,
	`pot_remainder` integer DEFAULT 0 NOT NULL,
	`started_at` integer DEFAULT 0 NOT NULL,
	`ends_at` integer NOT NULL,
	`settled_at` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `party_war_members` (
	`war_id` integer NOT NULL,
	`party_id` integer NOT NULL,
	`citizen_id` integer NOT NULL,
	`hits` integer DEFAULT 0 NOT NULL,
	`last_score_at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`war_id`, `citizen_id`)
);

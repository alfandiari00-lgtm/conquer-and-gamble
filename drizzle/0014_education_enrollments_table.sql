CREATE TABLE `education_enrollments` (
	`citizen_id` integer PRIMARY KEY NOT NULL,
	`course_key` text NOT NULL,
	`started_at` integer DEFAULT 0 NOT NULL,
	`ends_at` integer DEFAULT 0 NOT NULL
);

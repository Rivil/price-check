CREATE TABLE `captcha_wait` (
	`shop` text PRIMARY KEY NOT NULL,
	`page_url` text NOT NULL,
	`started_at` integer NOT NULL,
	`last_try_at` integer,
	`notified_at` integer
);

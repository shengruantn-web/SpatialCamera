ALTER TABLE `captures` ADD `checkpoint_key` text;--> statement-breakpoint
ALTER TABLE `captures` ADD `checkpoint_bytes` integer;--> statement-breakpoint
ALTER TABLE `captures` ADD `checkpoint_backend` text;--> statement-breakpoint
ALTER TABLE `captures` ADD `checkpoint_version` text;--> statement-breakpoint
ALTER TABLE `captures` ADD `checkpoint_inputs` text;
ALTER TABLE `captures` ADD `extracted_frame_count` integer;--> statement-breakpoint
ALTER TABLE `captures` ADD `research_export` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `captures` ADD `research_key` text;--> statement-breakpoint
ALTER TABLE `captures` ADD `research_bytes` integer;--> statement-breakpoint
ALTER TABLE `captures` ADD `research_ply_sha256` text;--> statement-breakpoint
ALTER TABLE `captures` ADD `research_sha256` text;
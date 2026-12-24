ALTER TABLE "automation" ADD COLUMN "when" jsonb;--> statement-breakpoint
ALTER TABLE "automation" ADD COLUMN "schema_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "automation" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "automation" ADD COLUMN "mode" text DEFAULT 'event' NOT NULL;--> statement-breakpoint
ALTER TABLE "automation_run" ADD COLUMN "event" text;--> statement-breakpoint
ALTER TABLE "automation_run" ADD COLUMN "revision" integer;--> statement-breakpoint
ALTER TABLE "card" ADD COLUMN "automation_facts" jsonb;
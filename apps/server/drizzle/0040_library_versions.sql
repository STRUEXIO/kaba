CREATE TABLE "library_file_version" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"file_id" uuid NOT NULL,
	"board_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"name" text NOT NULL,
	"mime" text NOT NULL,
	"size" integer NOT NULL,
	"width" integer,
	"height" integer,
	"placeholder" text,
	"variants" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"storage_key" text NOT NULL,
	"uploader_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "library_file" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "library_file_version" ADD CONSTRAINT "library_file_version_file_id_library_file_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."library_file"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_file_version" ADD CONSTRAINT "library_file_version_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_file_version" ADD CONSTRAINT "library_file_version_uploader_id_user_id_fk" FOREIGN KEY ("uploader_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_version_file_idx" ON "library_file_version" USING btree ("file_id","version");--> statement-breakpoint
CREATE INDEX "library_version_storage_idx" ON "library_file_version" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "library_file_trash_idx" ON "library_file" USING btree ("trashed_at");--> statement-breakpoint
-- 0.55: Termine vor 1900 (z. B. Zwischenwerte „0002-…“ beim Tippen des Jahres) liest JavaScript in Europe/Berlin
-- nicht (Versatz mit Sekunden) – solche Karten ließen sich nicht mehr laden. Diese Werte entfernen.
UPDATE "card" SET "start_at" = NULL, "start_has_time" = false WHERE "start_at" < '1900-01-01T00:00:00Z' OR "start_at" >= '3000-01-01T00:00:00Z';--> statement-breakpoint
UPDATE "card" SET "due_at" = NULL, "due_has_time" = false WHERE "due_at" < '1900-01-01T00:00:00Z' OR "due_at" >= '3000-01-01T00:00:00Z';

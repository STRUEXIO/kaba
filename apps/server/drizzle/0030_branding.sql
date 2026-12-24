CREATE TABLE "branding_asset" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"team_id" uuid,
	"board_id" uuid,
	"kind" text NOT NULL,
	"mime" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"variants" jsonb NOT NULL,
	"size" integer NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "branding_config" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"team_id" uuid,
	"board_id" uuid,
	"values" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "branding_config_scope_ck" CHECK (("branding_config"."scope" = 'instance' and "branding_config"."team_id" is null and "branding_config"."board_id" is null) or ("branding_config"."scope" = 'team' and "branding_config"."team_id" is not null and "branding_config"."board_id" is null) or ("branding_config"."scope" = 'board' and "branding_config"."board_id" is not null and "branding_config"."team_id" is null))
);
--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "appearance" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "branding_asset" ADD CONSTRAINT "branding_asset_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branding_asset" ADD CONSTRAINT "branding_asset_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branding_asset" ADD CONSTRAINT "branding_asset_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branding_config" ADD CONSTRAINT "branding_config_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branding_config" ADD CONSTRAINT "branding_config_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branding_config" ADD CONSTRAINT "branding_config_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "branding_asset_team_idx" ON "branding_asset" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "branding_asset_board_idx" ON "branding_asset" USING btree ("board_id");--> statement-breakpoint
CREATE UNIQUE INDEX "branding_config_instance_uq" ON "branding_config" USING btree ("scope") WHERE "branding_config"."scope" = 'instance';--> statement-breakpoint
CREATE UNIQUE INDEX "branding_config_team_uq" ON "branding_config" USING btree ("team_id") WHERE "branding_config"."team_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "branding_config_board_uq" ON "branding_config" USING btree ("board_id") WHERE "branding_config"."board_id" is not null;--> statement-breakpoint
-- T06: bisherige board.background-Werte übernehmen, wenn sie eine sichere Farbe sind; alles andere bleibt neutral
INSERT INTO "branding_config" ("scope", "board_id", "values")
SELECT 'board', "id", jsonb_build_object('logo', '{"mode":"inherit"}'::jsonb, 'accent', '{"mode":"inherit"}'::jsonb, 'header', 'inherit', 'background', jsonb_build_object('mode', 'solid', 'color', lower("background")))
FROM "board" WHERE "background" ~* '^#[0-9a-f]{6}$';

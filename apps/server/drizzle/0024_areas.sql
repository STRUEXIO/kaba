CREATE TABLE "area" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "area_member" (
	"area_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "area_member_area_id_user_id_pk" PRIMARY KEY("area_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "folder" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"area_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "board" ADD COLUMN "area_id" uuid;--> statement-breakpoint
ALTER TABLE "board" ADD COLUMN "folder_id" uuid;--> statement-breakpoint
ALTER TABLE "board" ADD COLUMN "placement_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "area" ADD CONSTRAINT "area_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "area" ADD CONSTRAINT "area_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "area_member" ADD CONSTRAINT "area_member_area_id_area_id_fk" FOREIGN KEY ("area_id") REFERENCES "public"."area"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "area_member" ADD CONSTRAINT "area_member_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder" ADD CONSTRAINT "folder_area_id_area_id_fk" FOREIGN KEY ("area_id") REFERENCES "public"."area"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "area_team_idx" ON "area" USING btree ("team_id");--> statement-breakpoint
CREATE UNIQUE INDEX "area_id_team_idx" ON "area" USING btree ("id","team_id");--> statement-breakpoint
CREATE INDEX "area_member_user_idx" ON "area_member" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "folder_name_idx" ON "folder" USING btree ("area_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "folder_id_area_idx" ON "folder" USING btree ("id","area_id");--> statement-breakpoint
ALTER TABLE "board" ADD CONSTRAINT "board_area_id_area_id_fk" FOREIGN KEY ("area_id") REFERENCES "public"."area"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board" ADD CONSTRAINT "board_folder_id_folder_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."folder"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Ordner nur zusammen mit seinem Bereich; Bereich gehört zum Team des Boards (A02, M03 Teams)
ALTER TABLE "board" ADD CONSTRAINT "board_folder_needs_area_chk" CHECK ("folder_id" IS NULL OR "area_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "board" ADD CONSTRAINT "board_folder_in_area_fk" FOREIGN KEY ("folder_id", "area_id") REFERENCES "public"."folder"("id", "area_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board" ADD CONSTRAINT "board_area_in_team_fk" FOREIGN KEY ("area_id", "team_id") REFERENCES "public"."area"("id", "team_id") ON DELETE restrict ON UPDATE no action;

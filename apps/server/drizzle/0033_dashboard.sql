CREATE TABLE "dashboard" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"owner_id" text,
	"team_id" uuid,
	"board_id" uuid,
	"title" text NOT NULL,
	"filter" jsonb NOT NULL,
	"widgets" jsonb NOT NULL,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "dashboard_scope_ck" CHECK (("dashboard"."scope" = 'personal' and "dashboard"."owner_id" is not null and "dashboard"."team_id" is null and "dashboard"."board_id" is null) or ("dashboard"."scope" = 'team' and "dashboard"."team_id" is not null and "dashboard"."owner_id" is null and "dashboard"."board_id" is null) or ("dashboard"."scope" = 'board' and "dashboard"."board_id" is not null and "dashboard"."owner_id" is null and "dashboard"."team_id" is null))
);
--> statement-breakpoint
CREATE TABLE "dashboard_preference" (
	"user_id" text PRIMARY KEY NOT NULL,
	"start_dashboard_id" uuid,
	"last_dashboard_id" uuid,
	"mobile_order" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dashboard" ADD CONSTRAINT "dashboard_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard" ADD CONSTRAINT "dashboard_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard" ADD CONSTRAINT "dashboard_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard" ADD CONSTRAINT "dashboard_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_preference" ADD CONSTRAINT "dashboard_preference_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_preference" ADD CONSTRAINT "dashboard_preference_start_dashboard_id_dashboard_id_fk" FOREIGN KEY ("start_dashboard_id") REFERENCES "public"."dashboard"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_preference" ADD CONSTRAINT "dashboard_preference_last_dashboard_id_dashboard_id_fk" FOREIGN KEY ("last_dashboard_id") REFERENCES "public"."dashboard"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dashboard_owner_idx" ON "dashboard" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "dashboard_team_idx" ON "dashboard" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "dashboard_board_idx" ON "dashboard" USING btree ("board_id");
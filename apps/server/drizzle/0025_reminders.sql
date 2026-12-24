CREATE TABLE "reminder_rule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"board_id" uuid NOT NULL,
	"card_id" uuid,
	"scope" text NOT NULL,
	"owner_id" text,
	"overrides_rule_id" uuid,
	"name" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"trigger" jsonb NOT NULL,
	"stages" jsonb NOT NULL,
	"channels" jsonb NOT NULL,
	"only_open" boolean DEFAULT true NOT NULL,
	"include_actor" boolean DEFAULT false NOT NULL,
	"time_zone" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"planned_version" integer DEFAULT 0 NOT NULL,
	"legacy" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reminder_rule_scope_chk" CHECK ((scope = 'board' and card_id is null and owner_id is null) or (scope = 'card' and card_id is not null and owner_id is null) or (scope = 'personal' and card_id is not null and owner_id is not null))
);
--> statement-breakpoint
CREATE TABLE "reminder_run" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"rule_id" uuid NOT NULL,
	"card_id" uuid NOT NULL,
	"stage" smallint NOT NULL,
	"occurrence" smallint DEFAULT 0 NOT NULL,
	"ref" text NOT NULL,
	"run_key" text NOT NULL,
	"actor_id" text,
	"due_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"result" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "card" ADD COLUMN "ready_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "card" ADD COLUMN "ready_phase" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "card" ADD COLUMN "column_entered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "run_id" bigint;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "push_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "dedupe_key" text;--> statement-breakpoint
ALTER TABLE "reminder_rule" ADD CONSTRAINT "reminder_rule_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminder_rule" ADD CONSTRAINT "reminder_rule_card_id_card_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."card"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminder_rule" ADD CONSTRAINT "reminder_rule_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminder_rule" ADD CONSTRAINT "reminder_rule_overrides_rule_id_reminder_rule_id_fk" FOREIGN KEY ("overrides_rule_id") REFERENCES "public"."reminder_rule"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminder_rule" ADD CONSTRAINT "reminder_rule_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminder_run" ADD CONSTRAINT "reminder_run_rule_id_reminder_rule_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."reminder_rule"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminder_run" ADD CONSTRAINT "reminder_run_card_id_card_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."card"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reminder_rule_board_idx" ON "reminder_rule" USING btree ("board_id");--> statement-breakpoint
CREATE INDEX "reminder_rule_card_idx" ON "reminder_rule" USING btree ("card_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reminder_rule_override_idx" ON "reminder_rule" USING btree ("card_id","overrides_rule_id") WHERE "reminder_rule"."overrides_rule_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "reminder_run_key_idx" ON "reminder_run" USING btree ("run_key");--> statement-breakpoint
CREATE INDEX "reminder_run_due_idx" ON "reminder_run" USING btree ("due_at") WHERE "reminder_run"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "reminder_run_rule_card_idx" ON "reminder_run" USING btree ("rule_id","card_id");--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_run_id_reminder_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."reminder_run"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_push_after_idx" ON "notification" USING btree ("push_after") WHERE "notification"."push_after" is not null and "notification"."pushed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_dedupe_idx" ON "notification" USING btree ("user_id","dedupe_key") WHERE "notification"."dedupe_key" is not null;--> statement-breakpoint
-- T03: Die bisherige feste 24-Stunden-Fristerinnerung wird je Board ein sichtbarer Boardstandard.
-- Zeitzone „instance“ = Zeitzone der Instanz (TZ). Versand nur für künftige Zeitpunkte;
-- bereits erinnerte Fristen (due_reminder_sent_at) werden beim Planen als erledigt übernommen.
INSERT INTO "reminder_rule" ("board_id", "scope", "name", "enabled", "trigger", "stages", "channels", "only_open", "time_zone", "legacy")
SELECT b.id, 'board', '24 Stunden vor Fälligkeit', true, '{"type":"due"}'::jsonb,
  '[{"offset":{"mode":"duration","minutes":-1440},"recipients":{"assignees":true,"users":[],"groups":[]}}]'::jsonb,
  '{"email":true,"push":true}'::jsonb, true, 'instance', true
FROM "board" b;

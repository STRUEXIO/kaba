CREATE TABLE "card_series" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"board_id" uuid NOT NULL,
	"rule" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"time_zone" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"status_reason" text,
	"template" jsonb NOT NULL,
	"last_key" text,
	"generated" integer DEFAULT 0 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "card" ADD COLUMN "series_id" uuid;--> statement-breakpoint
ALTER TABLE "card" ADD COLUMN "occurrence_key" text;--> statement-breakpoint
ALTER TABLE "card_series" ADD CONSTRAINT "card_series_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_series" ADD CONSTRAINT "card_series_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "card_series_board_idx" ON "card_series" USING btree ("board_id");--> statement-breakpoint
CREATE INDEX "card_series_status_idx" ON "card_series" USING btree ("status");--> statement-breakpoint
ALTER TABLE "card" ADD CONSTRAINT "card_series_id_card_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."card_series"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "card_series_occurrence_idx" ON "card" USING btree ("series_id","occurrence_key") WHERE "card"."series_id" is not null;
CREATE TABLE "time_entry" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"card_id" uuid NOT NULL,
	"board_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"minutes" integer DEFAULT 0 NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "card" ADD COLUMN "recurrence" jsonb;--> statement-breakpoint
ALTER TABLE "card" ADD COLUMN "estimate_minutes" integer;--> statement-breakpoint
ALTER TABLE "time_entry" ADD CONSTRAINT "time_entry_card_id_card_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."card"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entry" ADD CONSTRAINT "time_entry_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entry" ADD CONSTRAINT "time_entry_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "time_entry_card_idx" ON "time_entry" USING btree ("card_id");--> statement-breakpoint
CREATE INDEX "time_entry_user_idx" ON "time_entry" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "time_entry_running_idx" ON "time_entry" USING btree ("user_id") WHERE "time_entry"."ended_at" is null;
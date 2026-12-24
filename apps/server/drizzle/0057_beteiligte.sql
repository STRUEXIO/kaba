CREATE TABLE "board_participant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"board_id" uuid NOT NULL,
	"name" text NOT NULL,
	"organization" text,
	"version" integer DEFAULT 0 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "card_participation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"board_id" uuid NOT NULL,
	"card_id" uuid NOT NULL,
	"participant_id" uuid,
	"role" text NOT NULL,
	"contribution" text,
	"position" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "board" ADD COLUMN "participants_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "board_participant" ADD CONSTRAINT "board_participant_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_participant" ADD CONSTRAINT "board_participant_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_participation" ADD CONSTRAINT "card_participation_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_participation" ADD CONSTRAINT "card_participation_card_id_card_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."card"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_participation" ADD CONSTRAINT "card_participation_participant_id_board_participant_id_fk" FOREIGN KEY ("participant_id") REFERENCES "public"."board_participant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_participation" ADD CONSTRAINT "card_participation_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "board_participant_board_idx" ON "board_participant" USING btree ("board_id");--> statement-breakpoint
CREATE INDEX "card_participation_board_idx" ON "card_participation" USING btree ("board_id");--> statement-breakpoint
CREATE INDEX "card_participation_card_idx" ON "card_participation" USING btree ("card_id");--> statement-breakpoint
CREATE INDEX "card_participation_participant_idx" ON "card_participation" USING btree ("participant_id");
CREATE TABLE "board_context_ref" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"board_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"kind" text NOT NULL,
	"card_id" uuid,
	"library_file_id" uuid,
	"url" text,
	"title" text,
	"purpose" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "card_relation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"board_id" uuid NOT NULL,
	"from_card_id" uuid NOT NULL,
	"to_card_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_relation_not_self" CHECK ("card_relation"."from_card_id" <> "card_relation"."to_card_id")
);
--> statement-breakpoint
ALTER TABLE "attachment" ADD COLUMN "relevance" text;--> statement-breakpoint
ALTER TABLE "board" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "board" ADD COLUMN "context_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "board_context_ref" ADD CONSTRAINT "board_context_ref_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_context_ref" ADD CONSTRAINT "board_context_ref_card_id_card_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."card"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_context_ref" ADD CONSTRAINT "board_context_ref_library_file_id_library_file_id_fk" FOREIGN KEY ("library_file_id") REFERENCES "public"."library_file"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_context_ref" ADD CONSTRAINT "board_context_ref_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_relation" ADD CONSTRAINT "card_relation_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_relation" ADD CONSTRAINT "card_relation_from_card_id_card_id_fk" FOREIGN KEY ("from_card_id") REFERENCES "public"."card"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_relation" ADD CONSTRAINT "card_relation_to_card_id_card_id_fk" FOREIGN KEY ("to_card_id") REFERENCES "public"."card"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_relation" ADD CONSTRAINT "card_relation_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "board_context_ref_board_idx" ON "board_context_ref" USING btree ("board_id","position");--> statement-breakpoint
CREATE INDEX "card_relation_board_idx" ON "card_relation" USING btree ("board_id");--> statement-breakpoint
CREATE INDEX "card_relation_from_idx" ON "card_relation" USING btree ("from_card_id");--> statement-breakpoint
CREATE INDEX "card_relation_to_idx" ON "card_relation" USING btree ("to_card_id");--> statement-breakpoint
CREATE UNIQUE INDEX "card_relation_pair_idx" ON "card_relation" USING btree (least("from_card_id", "to_card_id"),greatest("from_card_id", "to_card_id"));
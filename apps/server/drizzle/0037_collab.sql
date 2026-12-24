CREATE TABLE "card_ydoc" (
	"card_id" uuid PRIMARY KEY NOT NULL,
	"doc_id" uuid NOT NULL,
	"rev" integer NOT NULL,
	"state" "bytea" NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "card" ADD COLUMN "description_rev" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "card_ydoc" ADD CONSTRAINT "card_ydoc_card_id_card_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."card"("id") ON DELETE cascade ON UPDATE no action;
CREATE TABLE "card_dependency" (
	"card_id" uuid NOT NULL,
	"depends_on_id" uuid NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_dependency_card_id_depends_on_id_pk" PRIMARY KEY("card_id","depends_on_id")
);
--> statement-breakpoint
ALTER TABLE "card_dependency" ADD CONSTRAINT "card_dependency_card_id_card_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."card"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_dependency" ADD CONSTRAINT "card_dependency_depends_on_id_card_id_fk" FOREIGN KEY ("depends_on_id") REFERENCES "public"."card"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_dependency" ADD CONSTRAINT "card_dependency_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "card_dependency_on_idx" ON "card_dependency" USING btree ("depends_on_id");
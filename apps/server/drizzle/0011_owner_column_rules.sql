ALTER TABLE "card" ADD COLUMN "owner_id" text;--> statement-breakpoint
ALTER TABLE "board_column" ADD COLUMN "entry_rule" text;--> statement-breakpoint
ALTER TABLE "board_column" ADD COLUMN "exit_rule" text;--> statement-breakpoint
ALTER TABLE "card" ADD CONSTRAINT "card_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;
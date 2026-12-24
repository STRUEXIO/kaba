ALTER TABLE "card" DROP CONSTRAINT "card_column_id_board_column_id_fk";
--> statement-breakpoint
ALTER TABLE "card" ADD CONSTRAINT "card_column_id_board_column_id_fk" FOREIGN KEY ("column_id") REFERENCES "public"."board_column"("id") ON DELETE no action ON UPDATE no action;
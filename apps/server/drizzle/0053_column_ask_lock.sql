ALTER TABLE "board_column" ADD COLUMN "entry_ask" jsonb;--> statement-breakpoint
ALTER TABLE "board_column" ADD COLUMN "locked" boolean DEFAULT false NOT NULL;
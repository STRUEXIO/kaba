ALTER TABLE "card" ADD COLUMN "last_activity_at" timestamp with time zone;--> statement-breakpoint
UPDATE "card" SET "last_activity_at" = "updated_at" WHERE "last_activity_at" IS NULL;--> statement-breakpoint
UPDATE "card" c SET "column_entered_at" = coalesce((SELECT max(h."at") FROM "card_column_history" h WHERE h."card_id" = c."id" AND h."to_column_id" = c."column_id"), c."created_at") WHERE c."column_entered_at" IS NULL;

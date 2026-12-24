DROP INDEX "dashboard_board_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "dashboard_board_uq" ON "dashboard" USING btree ("board_id");
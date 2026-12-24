CREATE TABLE "library_folder_board" (
	"folder_id" uuid NOT NULL,
	"board_id" uuid NOT NULL,
	CONSTRAINT "library_folder_board_folder_id_board_id_pk" PRIMARY KEY("folder_id","board_id")
);
--> statement-breakpoint
ALTER TABLE "library_file" ALTER COLUMN "board_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "library_file_version" ALTER COLUMN "board_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "library_folder" ALTER COLUMN "board_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "library_file" ADD COLUMN "team_id" uuid;--> statement-breakpoint
ALTER TABLE "library_file_version" ADD COLUMN "team_id" uuid;--> statement-breakpoint
ALTER TABLE "library_folder" ADD COLUMN "team_id" uuid;--> statement-breakpoint
ALTER TABLE "library_folder" ADD COLUMN "publish" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "team" ADD COLUMN "library_edit" text DEFAULT 'admins' NOT NULL;--> statement-breakpoint
ALTER TABLE "library_folder_board" ADD CONSTRAINT "library_folder_board_folder_id_library_folder_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."library_folder"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_folder_board" ADD CONSTRAINT "library_folder_board_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_folder_board_board_idx" ON "library_folder_board" USING btree ("board_id");--> statement-breakpoint
ALTER TABLE "library_file" ADD CONSTRAINT "library_file_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_file_version" ADD CONSTRAINT "library_file_version_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "library_folder" ADD CONSTRAINT "library_folder_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_file_team_idx" ON "library_file" USING btree ("team_id","folder_id");--> statement-breakpoint
CREATE INDEX "library_folder_team_idx" ON "library_folder" USING btree ("team_id","parent_id");--> statement-breakpoint
ALTER TABLE "library_file" ADD CONSTRAINT "library_file_owner" CHECK (num_nonnulls("library_file"."board_id", "library_file"."team_id") = 1);--> statement-breakpoint
ALTER TABLE "library_folder" ADD CONSTRAINT "library_folder_owner" CHECK (num_nonnulls("library_folder"."board_id", "library_folder"."team_id") = 1);
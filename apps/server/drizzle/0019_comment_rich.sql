ALTER TABLE "attachment" ADD COLUMN "comment_id" uuid;--> statement-breakpoint
ALTER TABLE "attachment" ADD COLUMN "draft" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "comment" ADD COLUMN "format" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "comment" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "attachment" ADD CONSTRAINT "attachment_comment_id_comment_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."comment"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachment_comment_idx" ON "attachment" USING btree ("comment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "comment_client_idx" ON "comment" USING btree ("author_id","client_id") WHERE client_id is not null;
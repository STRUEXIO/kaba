CREATE TABLE "board_form" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"board_id" uuid NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"pause_reason" text,
	"draft" jsonb NOT NULL,
	"draft_revision" integer DEFAULT 0 NOT NULL,
	"active_version_id" uuid,
	"access" jsonb DEFAULT '{"allTeam":false,"groupIds":[],"userIds":[]}'::jsonb NOT NULL,
	"public_enabled" boolean DEFAULT false NOT NULL,
	"link_token_hash" text,
	"link_created_at" timestamp with time zone,
	"opens_at" timestamp with time zone,
	"closes_at" timestamp with time zone,
	"closed_message" text,
	"max_submissions" integer,
	"daily_limit" integer,
	"submission_count" integer DEFAULT 0 NOT NULL,
	"notify" jsonb DEFAULT '{"userIds":[],"groupIds":[]}'::jsonb NOT NULL,
	"repair_issues" jsonb,
	"published_by" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "form_session" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"form_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"user_id" text,
	"public_hash" text,
	"answers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"submitted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "form_submission" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"form_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"card_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"attempt" text NOT NULL,
	"payload_hash" text NOT NULL,
	"answers" jsonb NOT NULL,
	"result" jsonb NOT NULL,
	"submitter_id" text,
	"contact" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "form_upload" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"question_key" text NOT NULL,
	"filename" text NOT NULL,
	"mime" text NOT NULL,
	"size" integer NOT NULL,
	"width" integer,
	"height" integer,
	"placeholder" text,
	"variants" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"storage_key" text NOT NULL,
	"status" text NOT NULL,
	"attachment_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "form_version" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"form_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"definition" jsonb NOT NULL,
	"snapshot" jsonb,
	"published_by" text,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "board_form" ADD CONSTRAINT "board_form_board_id_board_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."board"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_form" ADD CONSTRAINT "board_form_published_by_user_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_form" ADD CONSTRAINT "board_form_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_session" ADD CONSTRAINT "form_session_form_id_board_form_id_fk" FOREIGN KEY ("form_id") REFERENCES "public"."board_form"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_session" ADD CONSTRAINT "form_session_version_id_form_version_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."form_version"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_session" ADD CONSTRAINT "form_session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submission" ADD CONSTRAINT "form_submission_form_id_board_form_id_fk" FOREIGN KEY ("form_id") REFERENCES "public"."board_form"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submission" ADD CONSTRAINT "form_submission_version_id_form_version_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."form_version"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submission" ADD CONSTRAINT "form_submission_card_id_card_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."card"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_submission" ADD CONSTRAINT "form_submission_submitter_id_user_id_fk" FOREIGN KEY ("submitter_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_upload" ADD CONSTRAINT "form_upload_session_id_form_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."form_session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_version" ADD CONSTRAINT "form_version_form_id_board_form_id_fk" FOREIGN KEY ("form_id") REFERENCES "public"."board_form"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_version" ADD CONSTRAINT "form_version_published_by_user_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "board_form_board_idx" ON "board_form" USING btree ("board_id");--> statement-breakpoint
CREATE UNIQUE INDEX "board_form_link_idx" ON "board_form" USING btree ("link_token_hash");--> statement-breakpoint
CREATE INDEX "form_session_user_idx" ON "form_session" USING btree ("form_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "form_session_public_idx" ON "form_session" USING btree ("public_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "form_submission_session_idx" ON "form_submission" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "form_submission_card_idx" ON "form_submission" USING btree ("card_id");--> statement-breakpoint
CREATE UNIQUE INDEX "form_submission_seq_idx" ON "form_submission" USING btree ("form_id","seq");--> statement-breakpoint
CREATE INDEX "form_upload_session_idx" ON "form_upload" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "form_version_number_idx" ON "form_version" USING btree ("form_id","number");
CREATE TABLE "form_confirmation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"submission_id" uuid NOT NULL,
	"email" text NOT NULL,
	"token_hash" text NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_counter" (
	"key" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "rate_counter_key_window_start_pk" PRIMARY KEY("key","window_start")
);
--> statement-breakpoint
ALTER TABLE "board_form" ADD COLUMN "link_token_enc" text;--> statement-breakpoint
ALTER TABLE "board_form" ADD COLUMN "link_gen" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "form_session" ADD COLUMN "link_gen" integer;--> statement-breakpoint
ALTER TABLE "form_session" ADD COLUMN "challenge" text;--> statement-breakpoint
ALTER TABLE "form_session" ADD COLUMN "challenge_hash" text;--> statement-breakpoint
ALTER TABLE "form_session" ADD COLUMN "resume_hash" text;--> statement-breakpoint
ALTER TABLE "form_session" ADD COLUMN "resume_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "form_confirmation" ADD CONSTRAINT "form_confirmation_submission_id_form_submission_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."form_submission"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "form_confirmation_token_idx" ON "form_confirmation" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "form_confirmation_submission_idx" ON "form_confirmation" USING btree ("submission_id");
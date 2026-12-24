CREATE TABLE "automation_job" (
	"automation_id" uuid NOT NULL,
	"card_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"run_at" timestamp with time zone NOT NULL,
	"ref" text DEFAULT '' NOT NULL,
	"occurrence" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "automation_job_automation_id_card_id_kind_pk" PRIMARY KEY("automation_id","card_id","kind")
);
--> statement-breakpoint
ALTER TABLE "automation" ADD COLUMN "time_zone" text;--> statement-breakpoint
ALTER TABLE "automation_job" ADD CONSTRAINT "automation_job_automation_id_automation_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."automation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "automation_job_due_idx" ON "automation_job" USING btree ("status","run_at");--> statement-breakpoint
CREATE INDEX "automation_job_card_idx" ON "automation_job" USING btree ("card_id");
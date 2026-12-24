CREATE TABLE "automation_state" (
	"automation_id" uuid NOT NULL,
	"card_id" uuid NOT NULL,
	"satisfied" boolean NOT NULL,
	"phase" integer DEFAULT 0 NOT NULL,
	"ran_phase" integer DEFAULT 0 NOT NULL,
	"failed_phase" integer,
	"ran_once" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "automation_state_automation_id_card_id_pk" PRIMARY KEY("automation_id","card_id")
);
--> statement-breakpoint
ALTER TABLE "automation" ADD COLUMN "once" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "automation_state" ADD CONSTRAINT "automation_state_automation_id_automation_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."automation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "automation_state_card_idx" ON "automation_state" USING btree ("card_id");
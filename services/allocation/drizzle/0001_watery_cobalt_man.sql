CREATE TABLE "admit_cards" (
	"seq" bigserial NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"run_id" uuid NOT NULL,
	"centre_id" text NOT NULL,
	"shift" smallint NOT NULL,
	"seat_no" integer NOT NULL,
	"photo_version" integer NOT NULL,
	"status" text NOT NULL,
	"priority" text NOT NULL,
	"object_key" text NOT NULL,
	"pdf_sha256" text,
	"issued_at" timestamp with time zone NOT NULL,
	"generated_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	"superseded_reason" text,
	CONSTRAINT "admit_cards_seq_unique" UNIQUE("seq"),
	CONSTRAINT "admit_cards_generated_has_pdf" CHECK ("admit_cards"."status" <> 'generated' or "admit_cards"."pdf_sha256" is not null)
);
--> statement-breakpoint
ALTER TABLE "candidates" ADD COLUMN "full_name" text;--> statement-breakpoint
ALTER TABLE "candidates" ADD COLUMN "photo_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "candidates" ADD COLUMN "photo_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "admit_cards_candidate_version" ON "admit_cards" USING btree ("candidate_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "admit_cards_one_current" ON "admit_cards" USING btree ("candidate_id") WHERE "admit_cards"."status" in ('queued', 'generated');--> statement-breakpoint
CREATE INDEX "admit_cards_queue_idx" ON "admit_cards" USING btree ("cycle_id","priority","status","seq");
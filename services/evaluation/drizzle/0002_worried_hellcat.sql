CREATE TABLE "objection_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "objection_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"cycle_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"shift" smallint NOT NULL,
	"question_no" smallint NOT NULL,
	"claimed_answer" text NOT NULL,
	"status" text NOT NULL,
	"decided_by" text,
	"decision_note" text,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "objection_items" ADD CONSTRAINT "objection_items_batch_id_objection_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."objection_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "objection_items_once" ON "objection_items" USING btree ("candidate_id","key_version","shift","question_no");--> statement-breakpoint
CREATE INDEX "objection_items_question_idx" ON "objection_items" USING btree ("cycle_id","key_version","shift","question_no","status");
CREATE TABLE "answer_keys" (
	"cycle_id" text NOT NULL,
	"key_version" integer NOT NULL,
	"shift" smallint NOT NULL,
	"question_no" smallint NOT NULL,
	"accepted" text NOT NULL,
	"dropped" boolean DEFAULT false NOT NULL,
	CONSTRAINT "answer_keys_cycle_id_key_version_shift_question_no_pk" PRIMARY KEY("cycle_id","key_version","shift","question_no"),
	CONSTRAINT "answer_keys_question_range" CHECK ("answer_keys"."question_no" between 1 and 150),
	CONSTRAINT "answer_keys_accepted" CHECK ("answer_keys"."dropped" or "answer_keys"."accepted" ~ '^[ABCD]{1,4}$')
);
--> statement-breakpoint
CREATE TABLE "attendance" (
	"cycle_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"shift" smallint NOT NULL,
	"centre_id" text NOT NULL,
	"status" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attendance_cycle_id_candidate_id_shift_pk" PRIMARY KEY("cycle_id","candidate_id","shift")
);
--> statement-breakpoint
CREATE TABLE "batch_items" (
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"sheet_ref" text NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"received_at" timestamp with time zone,
	"outcome" text,
	CONSTRAINT "batch_items_hub_id_batch_id_sheet_ref_pk" PRIMARY KEY("hub_id","batch_id","sheet_ref")
);
--> statement-breakpoint
CREATE TABLE "centre_reports" (
	"cycle_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" smallint NOT NULL,
	"expected_records" integer NOT NULL,
	"closed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "centre_reports_cycle_id_centre_id_shift_pk" PRIMARY KEY("cycle_id","centre_id","shift")
);
--> statement-breakpoint
CREATE TABLE "cycle_counters" (
	"cycle_id" text PRIMARY KEY NOT NULL,
	"sheets_received" bigint DEFAULT 0 NOT NULL,
	"duplicate_receipts" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "key_sets" (
	"cycle_id" text NOT NULL,
	"version" integer NOT NULL,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"current" boolean DEFAULT false NOT NULL,
	CONSTRAINT "key_sets_cycle_id_version_pk" PRIMARY KEY("cycle_id","version")
);
--> statement-breakpoint
CREATE TABLE "review_tasks" (
	"sheet_id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"status" text NOT NULL,
	"claimed_by" text,
	"claimed_until" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"sheet_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"cycle_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"shift" smallint NOT NULL,
	"sheet_sha256" text NOT NULL,
	"raw_quarters" integer NOT NULL,
	"correct" smallint NOT NULL,
	"wrong" smallint NOT NULL,
	"blank" smallint NOT NULL,
	"dropped_awarded" smallint NOT NULL,
	"outcome" text NOT NULL,
	"scored_at" timestamp with time zone NOT NULL,
	CONSTRAINT "scores_sheet_id_key_version_pk" PRIMARY KEY("sheet_id","key_version"),
	CONSTRAINT "scores_raw_range" CHECK ("scores"."raw_quarters" between -150 and 600)
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"sha256" text NOT NULL,
	"object_key" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"first_hub_id" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"candidate_id" uuid,
	"shift" smallint,
	"responses" text,
	"read_by" text,
	"problem" text,
	"read_at" timestamp with time zone,
	CONSTRAINT "sheets_sha256_unique" UNIQUE("sha256"),
	CONSTRAINT "sheets_responses_length" CHECK ("sheets"."responses" is null or length("sheets"."responses") = 150)
);
--> statement-breakpoint
CREATE TABLE "upload_batches" (
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"cycle_id" text NOT NULL,
	"sheets_expected" integer NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "upload_batches_hub_id_batch_id_pk" PRIMARY KEY("hub_id","batch_id")
);
--> statement-breakpoint
CREATE INDEX "batch_items_sha_idx" ON "batch_items" USING btree ("sha256");--> statement-breakpoint
CREATE UNIQUE INDEX "key_sets_one_current" ON "key_sets" USING btree ("cycle_id") WHERE "key_sets"."current";--> statement-breakpoint
CREATE INDEX "review_tasks_open_idx" ON "review_tasks" USING btree ("cycle_id","status","created_at");--> statement-breakpoint
CREATE INDEX "scores_cycle_key_idx" ON "scores" USING btree ("cycle_id","key_version","shift");--> statement-breakpoint
CREATE UNIQUE INDEX "sheets_one_per_candidate_shift" ON "sheets" USING btree ("cycle_id","candidate_id","shift") WHERE "sheets"."status" in ('read', 'needs_review', 'flagged_absent');--> statement-breakpoint
CREATE INDEX "sheets_cycle_status_idx" ON "sheets" USING btree ("cycle_id","status");
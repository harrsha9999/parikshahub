CREATE TABLE "cycle_clocks" (
	"cycle_id" text PRIMARY KEY NOT NULL,
	"offset_ms" bigint NOT NULL,
	"set_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "result_changes" (
	"cycle_id" text NOT NULL,
	"revision" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"before" jsonb,
	"after" jsonb,
	CONSTRAINT "result_changes_cycle_id_revision_candidate_id_pk" PRIMARY KEY("cycle_id","revision","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "result_revisions" (
	"cycle_id" text NOT NULL,
	"revision" integer NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"hash" text NOT NULL,
	"rows" integer NOT NULL,
	"changed" integer NOT NULL,
	"status" text NOT NULL,
	"loaded_at" timestamp with time zone,
	CONSTRAINT "result_revisions_cycle_id_revision_pk" PRIMARY KEY("cycle_id","revision")
);
--> statement-breakpoint
CREATE TABLE "result_rows" (
	"cycle_id" text NOT NULL,
	"revision" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"rank" integer NOT NULL,
	"application_no" text,
	"date_of_birth" date,
	"normalised_centi" integer NOT NULL,
	"raw_quarters" integer NOT NULL,
	"wrong" smallint NOT NULL,
	"shift" smallint NOT NULL,
	"department_code" text,
	CONSTRAINT "result_rows_cycle_id_revision_candidate_id_pk" PRIMARY KEY("cycle_id","revision","candidate_id")
);
--> statement-breakpoint
CREATE INDEX "result_changes_candidate_idx" ON "result_changes" USING btree ("candidate_id");
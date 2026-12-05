CREATE TABLE "normalisation_versions" (
	"cycle_id" text NOT NULL,
	"version" integer NOT NULL,
	"key_version" integer NOT NULL,
	"method" text NOT NULL,
	"reason" text NOT NULL,
	"candidates" integer NOT NULL,
	"stats" text NOT NULL,
	"input_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "normalisation_versions_cycle_id_version_pk" PRIMARY KEY("cycle_id","version")
);
--> statement-breakpoint
CREATE TABLE "normalised_marks" (
	"cycle_id" text NOT NULL,
	"norm_version" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"sheet_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"shift" smallint NOT NULL,
	"raw_quarters" integer NOT NULL,
	"wrong" smallint NOT NULL,
	"normalised_centi" integer NOT NULL,
	CONSTRAINT "normalised_marks_cycle_id_norm_version_candidate_id_pk" PRIMARY KEY("cycle_id","norm_version","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "revision_processes" (
	"cycle_id" text NOT NULL,
	"key_version" integer NOT NULL,
	"status" text NOT NULL,
	"blocked_reason" text,
	"norm_version" integer,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "revision_processes_cycle_id_key_version_pk" PRIMARY KEY("cycle_id","key_version")
);
--> statement-breakpoint
CREATE INDEX "normalised_marks_candidate_idx" ON "normalised_marks" USING btree ("candidate_id");
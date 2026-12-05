CREATE TABLE "candidate_facts" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"application_no" text,
	"date_of_birth" date
);
--> statement-breakpoint
CREATE TABLE "cycle_clocks" (
	"cycle_id" text PRIMARY KEY NOT NULL,
	"offset_ms" bigint NOT NULL,
	"set_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "departments" (
	"cycle_id" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"posts" integer NOT NULL,
	"display_order" integer NOT NULL,
	"webhook_url" text,
	CONSTRAINT "departments_cycle_id_code_pk" PRIMARY KEY("cycle_id","code")
);
--> statement-breakpoint
CREATE TABLE "merit_lists" (
	"cycle_id" text NOT NULL,
	"norm_version" integer NOT NULL,
	"key_version" integer NOT NULL,
	"input_hash" text NOT NULL,
	"candidates" integer NOT NULL,
	"built_at" timestamp with time zone NOT NULL,
	CONSTRAINT "merit_lists_cycle_id_norm_version_pk" PRIMARY KEY("cycle_id","norm_version")
);
--> statement-breakpoint
CREATE TABLE "merit_rows" (
	"cycle_id" text NOT NULL,
	"norm_version" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"rank" integer,
	"normalised_centi" integer NOT NULL,
	"wrong" smallint NOT NULL,
	"raw_quarters" integer NOT NULL,
	"shift" smallint NOT NULL,
	"date_of_birth" date,
	CONSTRAINT "merit_rows_cycle_id_norm_version_candidate_id_pk" PRIMARY KEY("cycle_id","norm_version","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "revision_changes" (
	"cycle_id" text NOT NULL,
	"revision" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"before" jsonb,
	"after" jsonb,
	CONSTRAINT "revision_changes_cycle_id_revision_candidate_id_pk" PRIMARY KEY("cycle_id","revision","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "revision_rows" (
	"cycle_id" text NOT NULL,
	"revision" integer NOT NULL,
	"rank" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"application_no" text,
	"date_of_birth" date,
	"normalised_centi" integer NOT NULL,
	"wrong" smallint NOT NULL,
	"raw_quarters" integer NOT NULL,
	"shift" smallint NOT NULL,
	"department_code" text,
	CONSTRAINT "revision_rows_cycle_id_revision_candidate_id_pk" PRIMARY KEY("cycle_id","revision","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"cycle_id" text NOT NULL,
	"revision" integer NOT NULL,
	"norm_version" integer NOT NULL,
	"key_version" integer NOT NULL,
	"reason" text NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"hash" text NOT NULL,
	"rows" integer NOT NULL,
	"departments_snapshot" jsonb NOT NULL,
	"changed" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "revisions_cycle_id_revision_pk" PRIMARY KEY("cycle_id","revision")
);
--> statement-breakpoint
CREATE INDEX "merit_rows_rank_idx" ON "merit_rows" USING btree ("cycle_id","norm_version","rank");--> statement-breakpoint
CREATE UNIQUE INDEX "revision_rows_rank" ON "revision_rows" USING btree ("cycle_id","revision","rank");--> statement-breakpoint
CREATE UNIQUE INDEX "revisions_one_live" ON "revisions" USING btree ("cycle_id") WHERE "revisions"."status" = 'published';
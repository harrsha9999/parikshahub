CREATE TABLE "cards" (
	"card_id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"rank" smallint NOT NULL,
	"priority" text NOT NULL,
	"seq" bigint NOT NULL,
	"centre_id" text NOT NULL,
	"centre_name" text NOT NULL,
	"centre_address" text,
	"district_code" text NOT NULL,
	"shift" smallint NOT NULL,
	"seat_no" integer NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"generated_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	"superseded_reason" text,
	"object_key" text NOT NULL,
	"verify_url" text NOT NULL,
	"initials" text NOT NULL,
	"application_no_ending" text NOT NULL,
	"date_of_birth" text
);
--> statement-breakpoint
CREATE TABLE "signing_keys" (
	"name" text PRIMARY KEY NOT NULL,
	"pem" text NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "cards_candidate_idx" ON "cards" USING btree ("candidate_id");--> statement-breakpoint
CREATE INDEX "cards_queue_idx" ON "cards" USING btree ("cycle_id","priority","status","seq");
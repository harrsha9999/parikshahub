CREATE TABLE "allocation_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"status" text NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"input_hash" text,
	"output_hash" text,
	"stats" jsonb,
	"failure_reason" text,
	"active" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "candidates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"application_no" text,
	"district_prefs" jsonb,
	"needs_ground_floor" boolean,
	"needs_scribe" boolean,
	"applied_at" timestamp with time zone,
	"eligible" boolean DEFAULT false NOT NULL,
	"source_version" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"id" text PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"district_code" text NOT NULL,
	"name" text NOT NULL,
	"capacity" integer NOT NULL,
	"ground_floor_seats" integer NOT NULL,
	"scribe_seats" integer NOT NULL,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "centres_capacity_range" CHECK ("centres"."capacity" between 1 and 5000),
	CONSTRAINT "centres_special_seats_fit" CHECK ("centres"."ground_floor_seats" + "centres"."scribe_seats" <= "centres"."capacity")
);
--> statement-breakpoint
CREATE TABLE "seat_assignments" (
	"run_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"centre_id" text NOT NULL,
	"shift" smallint NOT NULL,
	"seat_no" integer NOT NULL,
	"ground_floor" boolean NOT NULL,
	"scribe_room" boolean NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL,
	"pref_rank" smallint NOT NULL,
	CONSTRAINT "seat_assignments_run_id_candidate_id_pk" PRIMARY KEY("run_id","candidate_id"),
	CONSTRAINT "seat_assignments_ground_floor_need" CHECK (not "seat_assignments"."needs_ground_floor" or "seat_assignments"."ground_floor"),
	CONSTRAINT "seat_assignments_scribe_need" CHECK (not "seat_assignments"."needs_scribe" or "seat_assignments"."scribe_room")
);
--> statement-breakpoint
CREATE TABLE "seats" (
	"centre_id" text NOT NULL,
	"shift" smallint NOT NULL,
	"seat_no" integer NOT NULL,
	"ground_floor" boolean NOT NULL,
	"scribe_room" boolean NOT NULL,
	CONSTRAINT "seats_centre_id_shift_seat_no_pk" PRIMARY KEY("centre_id","shift","seat_no"),
	CONSTRAINT "seats_with_flags" UNIQUE("centre_id","shift","seat_no","ground_floor","scribe_room"),
	CONSTRAINT "seats_shift_range" CHECK ("seats"."shift" between 1 and 3),
	CONSTRAINT "seats_scribe_on_ground_floor" CHECK (not "seats"."scribe_room" or "seats"."ground_floor")
);
--> statement-breakpoint
ALTER TABLE "seat_assignments" ADD CONSTRAINT "seat_assignments_run_id_allocation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seat_assignments" ADD CONSTRAINT "seat_assignments_real_seat" FOREIGN KEY ("centre_id","shift","seat_no","ground_floor","scribe_room") REFERENCES "public"."seats"("centre_id","shift","seat_no","ground_floor","scribe_room") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seats" ADD CONSTRAINT "seats_centre_id_centres_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centres"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "allocation_runs_one_active" ON "allocation_runs" USING btree ("cycle_id") WHERE "allocation_runs"."active";--> statement-breakpoint
CREATE INDEX "candidates_cycle_idx" ON "candidates" USING btree ("cycle_id","eligible");--> statement-breakpoint
CREATE INDEX "centres_cycle_district_idx" ON "centres" USING btree ("cycle_id","district_code");--> statement-breakpoint
CREATE UNIQUE INDEX "seat_assignments_one_per_seat" ON "seat_assignments" USING btree ("run_id","centre_id","shift","seat_no");--> statement-breakpoint
CREATE INDEX "seat_assignments_centre_idx" ON "seat_assignments" USING btree ("run_id","centre_id","shift");
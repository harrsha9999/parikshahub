CREATE TABLE "amendments" (
	"cycle_id" text NOT NULL,
	"number" integer NOT NULL,
	"kind" text NOT NULL,
	"centre_id" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "amendments_cycle_id_number_pk" PRIMARY KEY("cycle_id","number")
);
--> statement-breakpoint
ALTER TABLE "allocation_runs" ADD COLUMN "activate" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "allocation_runs" ADD COLUMN "amendments" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "amendments_centre_once" ON "amendments" USING btree ("cycle_id","centre_id");
CREATE TABLE "exam_schedules" (
	"cycle_id" text PRIMARY KEY NOT NULL,
	"schedule" jsonb NOT NULL,
	"scheduled_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "centres" ADD COLUMN "address" text;--> statement-breakpoint
UPDATE "centres" SET "address" = 'Plot ' || coalesce(substring("id" from '-C0*([0-9]+)$'), '1') || ', Exam Road, District ' || "district_code" WHERE "address" IS NULL;

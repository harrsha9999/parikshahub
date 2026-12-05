ALTER TABLE "cycles" ADD COLUMN "schedule" jsonb;--> statement-breakpoint
ALTER TABLE "cycles" ADD COLUMN "scheduled_at" timestamp with time zone;
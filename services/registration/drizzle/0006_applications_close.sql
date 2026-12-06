ALTER TABLE "cycles" ADD COLUMN "applications_closed_at" timestamp with time zone;--> statement-breakpoint
-- An exam whose seats are already allocated (the demo) stops taking applications.
UPDATE "cycles" SET "applications_closed_at" = now() WHERE "id" = 'demo-2027';

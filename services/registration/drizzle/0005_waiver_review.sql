ALTER TABLE "applicants" ADD COLUMN "waiver_status" text;--> statement-breakpoint
ALTER TABLE "applicants" ADD COLUMN "waiver_decided_by" text;--> statement-breakpoint
ALTER TABLE "applicants" ADD COLUMN "waiver_note" text;--> statement-breakpoint
-- Waivers granted before review existed count as approved.
UPDATE "applicants" SET "waiver_status" = 'approved' WHERE "fee_status" = 'waived';

CREATE TABLE "applicants" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL
);
--> statement-breakpoint
-- Everyone with a phone number registered: start the list from them.
INSERT INTO "applicants" ("candidate_id", "cycle_id") SELECT "candidate_id", "cycle_id" FROM "contacts" ON CONFLICT DO NOTHING;

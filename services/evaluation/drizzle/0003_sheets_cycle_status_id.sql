DROP INDEX "sheets_cycle_status_idx";--> statement-breakpoint
CREATE INDEX "sheets_cycle_status_idx" ON "sheets" USING btree ("cycle_id","status","id");
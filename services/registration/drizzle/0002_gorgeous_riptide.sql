CREATE TABLE "objection_refunds" (
	"item_id" uuid PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"applicant_id" uuid NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"done_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "objection_requests" (
	"batch_id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"applicant_id" uuid NOT NULL,
	"items" integer NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
DROP INDEX "ledger_one_per_order_kind";--> statement-breakpoint
DROP INDEX "payment_orders_one_open";--> statement-breakpoint
DROP INDEX "payment_orders_one_paid";--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "ref_item" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_orders" ADD COLUMN "reference_id" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_one_per_order_kind_item" ON "ledger_entries" USING btree ("order_id","kind","ref_item");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_one_open_v2" ON "payment_orders" USING btree ("applicant_id","purpose","reference_id") WHERE "payment_orders"."status" in ('created', 'pending');--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_one_paid_v2" ON "payment_orders" USING btree ("applicant_id","purpose","reference_id") WHERE "payment_orders"."status" = 'paid';
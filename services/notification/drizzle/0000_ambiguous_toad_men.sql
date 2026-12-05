CREATE TABLE "contacts" (
	"candidate_id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"phone" text NOT NULL,
	"full_name" text
);
--> statement-breakpoint
CREATE TABLE "deliveries" (
	"notification_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"status" text NOT NULL,
	"vendor_message_id" text,
	"attempted_at" timestamp with time zone NOT NULL,
	"receipt_at" timestamp with time zone,
	"last_error" text,
	CONSTRAINT "deliveries_notification_id_channel_pk" PRIMARY KEY("notification_id","channel")
);
--> statement-breakpoint
CREATE TABLE "department_messages" (
	"cycle_id" text NOT NULL,
	"department_code" text NOT NULL,
	"seq" integer NOT NULL,
	"revision" integer NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"webhook_url" text,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "department_messages_cycle_id_department_code_seq_pk" PRIMARY KEY("cycle_id","department_code","seq")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cycle_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"key" text NOT NULL,
	"text" text NOT NULL,
	"primary_channel" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "deliveries_vendor_id" ON "deliveries" USING btree ("vendor_message_id");--> statement-breakpoint
CREATE INDEX "deliveries_waiting_idx" ON "deliveries" USING btree ("status","attempted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "department_messages_once" ON "department_messages" USING btree ("cycle_id","department_code","revision","type");--> statement-breakpoint
CREATE INDEX "department_messages_due_idx" ON "department_messages" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_once_per_news" ON "notifications" USING btree ("candidate_id","key");--> statement-breakpoint
CREATE INDEX "notifications_status_idx" ON "notifications" USING btree ("status","created_at");
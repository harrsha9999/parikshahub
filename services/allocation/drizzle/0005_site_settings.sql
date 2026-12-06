CREATE TABLE "site_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"board_name" text NOT NULL,
	"platform_name" text NOT NULL,
	"changed_at" bigint NOT NULL
);

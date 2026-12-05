CREATE TABLE "pending_news" (
	"candidate_id" uuid NOT NULL,
	"key" text NOT NULL,
	"cycle_id" text NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pending_news_candidate_id_key_pk" PRIMARY KEY("candidate_id","key")
);

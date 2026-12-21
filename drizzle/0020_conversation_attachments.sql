ALTER TABLE "tech_kpi_attachment"
  ADD COLUMN "comment_id" uuid REFERENCES "tech_kpi_request_comment" ("id") ON DELETE CASCADE,
  ADD COLUMN "draft" boolean DEFAULT false NOT NULL,
  ADD CONSTRAINT "tech_kpi_attachment_conversation_target" CHECK (
    (NOT "draft" AND "comment_id" IS NULL)
    OR ("request_id" IS NOT NULL AND NOT ("draft" AND "comment_id" IS NOT NULL))
  );
--> statement-breakpoint
CREATE INDEX "tech_kpi_attachment_comment_idx" ON "tech_kpi_attachment" ("comment_id");
--> statement-breakpoint
ALTER TABLE "tech_kpi_tech_request" ADD COLUMN "conversation" jsonb, ADD COLUMN "parked_until" date, ADD COLUMN "resolved_at" timestamptz,
  ADD COLUMN "invalid" boolean DEFAULT false NOT NULL,
  ADD COLUMN "raised_again_from" text,
  ADD COLUMN "raised_again_as" text;
--> statement-breakpoint
UPDATE "tech_kpi_tech_request" SET "resolved_at" = "updated_at" WHERE "status" = 'answered';
--> statement-breakpoint
CREATE INDEX "tech_kpi_tech_request_reopen_idx" ON "tech_kpi_tech_request" ("resolved_at") WHERE "status" = 'answered';
--> statement-breakpoint
ALTER TABLE "tech_kpi_tech_request" ADD COLUMN "duplicate_of" text;
--> statement-breakpoint
CREATE TABLE "tech_kpi_ticket_follower" (
  "request_id" uuid NOT NULL REFERENCES "tech_kpi_tech_request" ("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  PRIMARY KEY ("request_id", "user_id")
);

CREATE TABLE "event_mail_logs" (
  "id" UUID NOT NULL,
  "event" TEXT NOT NULL,
  "dedupe_key" TEXT NOT NULL,
  "to_email" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "error" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "event_mail_logs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "event_mail_logs_dedupe_key_key" ON "event_mail_logs"("dedupe_key");
CREATE INDEX "event_mail_logs_created_at_idx" ON "event_mail_logs"("created_at");

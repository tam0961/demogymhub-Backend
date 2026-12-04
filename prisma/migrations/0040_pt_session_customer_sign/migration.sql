ALTER TABLE "pt_sessions" ADD COLUMN "customer_signature" TEXT;
ALTER TABLE "pt_sessions" ADD COLUMN "customer_signed_at" TIMESTAMPTZ;

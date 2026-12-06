CREATE TABLE "ticket_files" (
  "ticket_id" UUID NOT NULL,
  "data" BYTEA NOT NULL,
  "signed_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "signed_by" UUID,
  "emailed_at" TIMESTAMPTZ,
  "emailed_to" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "ticket_files_pkey" PRIMARY KEY ("ticket_id"),
  CONSTRAINT "ticket_files_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "contract_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

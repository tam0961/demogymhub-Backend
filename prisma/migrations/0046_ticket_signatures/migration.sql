CREATE TABLE "ticket_signatures" (
  "ticket_id" UUID NOT NULL,
  "party" TEXT NOT NULL,
  "data" TEXT NOT NULL,
  "signed_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "signed_by" UUID,
  CONSTRAINT "ticket_signatures_pkey" PRIMARY KEY ("ticket_id", "party"),
  CONSTRAINT "ticket_signatures_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "contract_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

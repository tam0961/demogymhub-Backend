CREATE TABLE "contract_files" (
  "contract_id" UUID NOT NULL,
  "data" BYTEA NOT NULL,
  "drive_url" TEXT,
  "drive_error" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "contract_files_pkey" PRIMARY KEY ("contract_id"),
  CONSTRAINT "contract_files_contract_id_fkey" FOREIGN KEY ("contract_id") REFERENCES "contracts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

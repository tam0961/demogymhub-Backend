CREATE TABLE "meal_plans" (
    "id" UUID NOT NULL,
    "member_id" UUID NOT NULL,
    "inbody_id" UUID NOT NULL,
    "inputs" JSONB NOT NULL,
    "result" JSONB NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "meal_plans_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "meal_plans_member_id_fkey" FOREIGN KEY ("member_id") REFERENCES "members"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "meal_plans_inbody_id_fkey" FOREIGN KEY ("inbody_id") REFERENCES "inbody_records"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "meal_plans_inbody_id_key" ON "meal_plans"("inbody_id");
CREATE INDEX "meal_plans_member_id_created_at_idx" ON "meal_plans"("member_id", "created_at");

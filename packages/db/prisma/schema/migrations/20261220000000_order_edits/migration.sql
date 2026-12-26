-- Wave 3b-4a - one row per edit of an order by staff: who, why, and its lines and totals before and after.
-- Written by hand, NOT applied by the agent; the owner applies it to production BEFORE any API that reads the table.
-- Additive (MIGRATIONS.md section 1): one new table with its own tenant_isolation policy. No change to a table that
-- exists, no backfill, no GRANT.
SET row_security = off;
SET lock_timeout = '5s';

CREATE TABLE "orders"."order_edits" (
  "tenant_id" TEXT NOT NULL,
  "attempt_id" UUID NOT NULL,
  "order_id" UUID NOT NULL,
  "actor_id" TEXT NOT NULL,
  "reason" TEXT
    CONSTRAINT "order_edits_reason_length_check" CHECK ("reason" IS NULL OR char_length("reason") BETWEEN 1 AND 500),
  "before" JSONB NOT NULL
    CONSTRAINT "order_edits_before_object_check" CHECK (jsonb_typeof("before") = 'object'),
  "after" JSONB NOT NULL
    CONSTRAINT "order_edits_after_object_check" CHECK (jsonb_typeof("after") = 'object'),
  "created_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "order_edits_pkey" PRIMARY KEY ("tenant_id", "attempt_id")
);

CREATE INDEX "order_edits_tenant_order_idx" ON "orders"."order_edits" ("tenant_id", "order_id", "created_at");

ALTER TABLE "orders"."order_edits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."order_edits" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "orders"."order_edits";
CREATE POLICY tenant_isolation ON "orders"."order_edits" FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

RESET lock_timeout;
RESET row_security;

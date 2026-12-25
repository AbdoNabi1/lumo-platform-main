-- Wave 3b-3 - who cancelled an order from its page, why, and whether the customer was told.
-- Written by hand, NOT applied by the agent; the owner applies it to production BEFORE any API that reads the table.
-- Additive (MIGRATIONS.md section 1): one new table with its own tenant_isolation policy. No change to a table that
-- exists, no backfill, no GRANT.
SET row_security = off;

CREATE TABLE "orders"."order_cancellations" (
  "tenant_id" TEXT NOT NULL,
  "order_id" UUID NOT NULL,
  "attempt_id" UUID NOT NULL,
  "reason" TEXT NOT NULL
    CONSTRAINT "order_cancellations_reason_check" CHECK ("reason" IN ('customer', 'inventory', 'fraud', 'declined', 'staff', 'other')),
  "note" TEXT
    CONSTRAINT "order_cancellations_note_length_check" CHECK ("note" IS NULL OR char_length("note") BETWEEN 1 AND 500),
  "notify_customer" BOOLEAN NOT NULL,
  "actor_id" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "order_cancellations_pkey" PRIMARY KEY ("tenant_id", "order_id")
);

ALTER TABLE "orders"."order_cancellations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."order_cancellations" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "orders"."order_cancellations";
CREATE POLICY tenant_isolation ON "orders"."order_cancellations" FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

RESET row_security;

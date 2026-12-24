-- Wave 3b-2b-1 - what staff chose for a refund (lines, shipping, reason, notify), stored before any money moves.
-- Written by hand, NOT applied by the agent; the owner applies it to production BEFORE any release whose worker or
-- API reads these tables.
-- Additive (MIGRATIONS.md section 1): two new tables with their own tenant_isolation policy. No change to a table
-- that exists, no backfill, no GRANT. `orders.order_refunds` stays the record of money that was paid.
SET row_security = off;

CREATE TABLE "orders"."order_refund_requests" (
  "tenant_id" TEXT NOT NULL,
  "id" UUID NOT NULL,
  "order_id" UUID NOT NULL,
  "refund_key" TEXT NOT NULL,
  "state" TEXT NOT NULL
    CONSTRAINT "order_refund_requests_state_check" CHECK ("state" IN ('open', 'done', 'void')),
  "amount_minor" INTEGER NOT NULL
    CONSTRAINT "order_refund_requests_amount_positive_check" CHECK ("amount_minor" > 0),
  "shipping_minor" INTEGER NOT NULL
    CONSTRAINT "order_refund_requests_shipping_check" CHECK ("shipping_minor" >= 0),
  "currency" TEXT NOT NULL
    CONSTRAINT "order_refund_requests_currency_length_check" CHECK (char_length("currency") = 3),
  "reason" TEXT
    CONSTRAINT "order_refund_requests_reason_length_check" CHECK ("reason" IS NULL OR char_length("reason") BETWEEN 1 AND 500),
  "notify_customer" BOOLEAN NOT NULL,
  "actor_id" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL,
  "settled_at" TIMESTAMP(3),
  CONSTRAINT "order_refund_requests_pkey" PRIMARY KEY ("tenant_id", "id"),
  CONSTRAINT "order_refund_requests_settled_check" CHECK (("state" = 'open') = ("settled_at" IS NULL))
);

CREATE TABLE "orders"."order_refund_request_lines" (
  "tenant_id" TEXT NOT NULL,
  "request_id" UUID NOT NULL,
  "order_item_id" UUID NOT NULL,
  "source" TEXT NOT NULL
    CONSTRAINT "order_refund_request_lines_source_check" CHECK ("source" IN ('unfulfilled', 'fulfilled')),
  "quantity" INTEGER NOT NULL
    CONSTRAINT "order_refund_request_lines_quantity_check" CHECK ("quantity" > 0),
  "amount_minor" INTEGER NOT NULL
    CONSTRAINT "order_refund_request_lines_amount_check" CHECK ("amount_minor" >= 0),
  CONSTRAINT "order_refund_request_lines_pkey" PRIMARY KEY ("tenant_id", "request_id", "order_item_id", "source"),
  CONSTRAINT "order_refund_request_lines_request_fkey" FOREIGN KEY ("tenant_id", "request_id")
    REFERENCES "orders"."order_refund_requests" ("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "order_refund_requests_tenant_key"
  ON "orders"."order_refund_requests" ("tenant_id", "refund_key");
CREATE INDEX "order_refund_requests_tenant_order_idx"
  ON "orders"."order_refund_requests" ("tenant_id", "order_id", "created_at");

ALTER TABLE "orders"."order_refund_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."order_refund_requests" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "orders"."order_refund_requests";
CREATE POLICY tenant_isolation ON "orders"."order_refund_requests" FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

ALTER TABLE "orders"."order_refund_request_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."order_refund_request_lines" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "orders"."order_refund_request_lines";
CREATE POLICY tenant_isolation ON "orders"."order_refund_request_lines" FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

RESET row_security;

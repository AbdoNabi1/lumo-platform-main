-- Wave 3b-2b-2 - refunded units the customer sends back go back in stock, from the refund page.
-- Written by hand, NOT applied by the agent; the owner applies it to production AFTER the worker of 3b-2b-1 runs on
-- every instance (it is the bridge that accepts the seven-kind CHECK) and BEFORE any release that reads these columns.
-- Additive / relaxing only (MIGRATIONS.md section 1): one nullable column, one widened CHECK, one new CHECK, one partial
-- unique index and the ledger read index recreated with a third kind on inventory.inventory_adjustments; three nullable
-- columns and two CHECKs on orders.order_refund_request_lines. No backfill, no data change, no policy, no GRANT.
-- The shipment CHECK and the shipment claim index are untouched: the worker's schema probe vouches for exactly those.
-- It locks the stock history while its rows are checked again, so run it in a quiet hour.
SET row_security = off;
SET lock_timeout = '5s';

-- 1. stock history: the order_refund kind + the refund request it belongs to (a bare id, never an FK)
ALTER TABLE "inventory"."inventory_adjustments"
  ADD COLUMN "refund_request_id" UUID;

ALTER TABLE "inventory"."inventory_adjustments" DROP CONSTRAINT "inventory_adjustments_kind_check";
ALTER TABLE "inventory"."inventory_adjustments"
  ADD CONSTRAINT "inventory_adjustments_kind_check"
  CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment', 'order_return', 'order_refund'));

-- the twin of inventory_adjustments_order_return_check, which already refuses a return id on this kind
ALTER TABLE "inventory"."inventory_adjustments"
  ADD CONSTRAINT "inventory_adjustments_order_refund_check"
  CHECK (
    ("kind" = 'order_refund'
      AND "order_ref" IS NOT NULL AND "order_ref" ~ '[^[:space:]]'
      AND "refund_request_id" IS NOT NULL
      AND "fulfillment_order_id" IS NULL
      AND "delta" > 0
      AND "reason" = 'return_restock'
      AND "actor_id" IS NOT NULL AND "actor_id" ~ '[^[:space:]]')
    OR ("kind" <> 'order_refund' AND "refund_request_id" IS NULL)
  );

-- one refund puts one stock row back at most once
CREATE UNIQUE INDEX "inventory_adjustments_order_refund_once_idx"
  ON "inventory"."inventory_adjustments" ("tenant_id", "refund_request_id", "item_id")
  WHERE "kind" = 'order_refund';

-- the ledger of one order: a query that names three kinds cannot use an index that covers two
DROP INDEX "inventory"."inventory_adjustments_order_ledger_idx";
CREATE INDEX "inventory_adjustments_order_ledger_idx"
  ON "inventory"."inventory_adjustments" ("tenant_id", "order_ref", "item_id")
  WHERE "kind" IN ('order_shipment', 'order_return', 'order_refund');

-- 2. refund request lines: where staff send the units back, and how many really went (NULL = not decided yet)
ALTER TABLE "orders"."order_refund_request_lines"
  ADD COLUMN "restock_item_id" UUID,
  ADD COLUMN "restock_warehouse_id" TEXT,
  ADD COLUMN "restocked_quantity" INTEGER;

ALTER TABLE "orders"."order_refund_request_lines"
  ADD CONSTRAINT "order_refund_request_lines_restock_check"
  CHECK (("restock_item_id" IS NULL) = ("restock_warehouse_id" IS NULL)
    AND ("restock_item_id" IS NULL OR "source" = 'fulfilled'));
ALTER TABLE "orders"."order_refund_request_lines"
  ADD CONSTRAINT "order_refund_request_lines_restocked_check"
  CHECK ("restocked_quantity" IS NULL
    OR ("restock_item_id" IS NOT NULL AND "restocked_quantity" BETWEEN 0 AND "quantity"));

RESET lock_timeout;
RESET row_security;

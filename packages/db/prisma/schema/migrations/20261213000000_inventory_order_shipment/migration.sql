-- Wave 3b-1b-1 — stock leaves On hand when a fulfilment is dispatched; honest manual shipment metadata.
-- Written by hand, NOT applied by the agent; the owner applies it to production before the release whose runtime uses it.
-- Additive / relaxing only (MIGRATIONS.md §1): two nullable columns + one widened CHECK + one new CHECK + one partial
-- unique index on inventory.inventory_adjustments; three nullable columns + one partial index on
-- fulfillment.fulfillment_orders. No backfill, no data change, no new policy, no GRANT. Every existing tenant_isolation
-- policy is untouched. (A reader of the OLD api would reject an unknown kind — the new kind is excluded from the default
-- history read.)
SET row_security = off;

-- 1. history ledger: new kind + order identity (bare ids, never FKs)
ALTER TABLE "inventory"."inventory_adjustments"
  ADD COLUMN "order_ref" TEXT,
  ADD COLUMN "fulfillment_order_id" UUID;

ALTER TABLE "inventory"."inventory_adjustments" DROP CONSTRAINT "inventory_adjustments_kind_check";
ALTER TABLE "inventory"."inventory_adjustments"
  ADD CONSTRAINT "inventory_adjustments_kind_check"
  CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment'));

-- an order_shipment row names its order and fulfilment and always REMOVES stock; its reason stays CHECK-valid ('correction')
ALTER TABLE "inventory"."inventory_adjustments"
  ADD CONSTRAINT "inventory_adjustments_order_shipment_check"
  CHECK ("kind" <> 'order_shipment' OR ("order_ref" IS NOT NULL AND "fulfillment_order_id" IS NOT NULL AND "delta" < 0));

-- 2. idempotency key per (fulfilment, physical stock row) — the claim target of CommitFulfillmentStock
CREATE UNIQUE INDEX "inventory_adjustments_order_shipment_once_idx"
  ON "inventory"."inventory_adjustments" ("tenant_id", "fulfillment_order_id", "item_id")
  WHERE "kind" = 'order_shipment';

-- 3. fulfilment: honest manual hand-off metadata + the cutover marker
ALTER TABLE "fulfillment"."fulfillment_orders"
  ADD COLUMN "manual_carrier_name" TEXT,
  ADD COLUMN "tracking_url" TEXT,
  ADD COLUMN "dispatched_at" TIMESTAMP(3);

-- 4. due-dispatch keyset scan of the reconciler: tenant-leading, ordered (dispatched_at, id), marked rows only
CREATE INDEX "fulfillment_orders_dispatched_idx"
  ON "fulfillment"."fulfillment_orders" ("tenant_id", "dispatched_at", "id")
  WHERE "dispatched_at" IS NOT NULL;

RESET row_security;
